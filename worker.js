
const API = "https://api.telegram.org";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (!env.BOT_TOKEN || !env.OWNER_ID || !env.CHANNEL_ID) {
      return new Response("Missing configuration", { status: 500 });
    }

    const webhookPath = `/${env.BOT_TOKEN}`;

    if (url.pathname === `${webhookPath}/setup` && request.method === "GET") {
      const webhookUrl = `${url.origin}${webhookPath}`;

      const result = await telegram(env, "setWebhook", {
        url: webhookUrl,
        allowed_updates: ["message"]
      });

      return Response.json(result);
    }

    if (url.pathname === webhookPath && request.method === "POST") {
      const update = await request.json();

      if (update.message) {
        await handleMessage(update.message, env);
      }

      return Response.json({ ok: true });
    }

    return new Response("Pinterest bot is running.");
  }
};

async function telegram(env, method, data) {
  const response = await fetch(
    `${API}/bot${env.BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data)
    }
  );

  const result = await response.json();

  if (!result.ok) {
    throw new Error(result.description || "Telegram API error");
  }

  return result;
}

async function reply(env, chatId, text) {
  return telegram(env, "sendMessage", {
    chat_id: chatId,
    text
  });
}

function decodeText(value) {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x2F;/gi, "/")
    .replace(/\\u002F/gi, "/")
    .replace(/\\\//g, "/")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function getMeta(html, property) {
  const tags = html.match(/<meta\b[^>]*>/gi) || [];

  for (const tag of tags) {
    const attrs = {};
    const regex = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
    let match;

    while ((match = regex.exec(tag)) !== null) {
      attrs[match[1].toLowerCase()] =
        match[2] ?? match[3] ?? match[4] ?? "";
    }

    if (
      (attrs.property || "").toLowerCase() === property.toLowerCase() ||
      (attrs.name || "").toLowerCase() === property.toLowerCase()
    ) {
      return decodeText(attrs.content || "");
    }
  }

  return null;
}

function findMedia(html) {
  const source = decodeText(html);

  // Find progressive MP4 video URLs.
  const videoMatches = source.match(
    /https?:\/\/v1\.pinimg\.com\/[^"'\\\s<>]+?\.mp4(?:\?[^"'\\\s<>]*)?/gi
  ) || [];

  const video = videoMatches.find(url =>
    !url.includes(".m3u8")
  );

  if (video) {
    return {
      type: "video",
      url: video
    };
  }

  // Try Open Graph and Twitter image metadata.
  let image =
    getMeta(html, "og:image") ||
    getMeta(html, "twitter:image");

  // Fallback: search Pinterest image CDN URLs.
  if (!image) {
    const matches = source.match(
      /https?:\/\/i\.pinimg\.com\/(?:originals|736x|564x|474x|236x)\/[^"'\\\s<>]+?\.(?:jpg|jpeg|png|webp)(?:\?[^"'\\\s<>]*)?/gi
    ) || [];

    image = matches[0] || null;
  }

  if (!image) {
    throw new Error("No public image or MP4 was found.");
  }

  // Prefer Pinterest original image quality.
  image = image.replace(
    /\/(?:736x|564x|474x|236x)\//,
    "/originals/"
  );

  return {
    type: "photo",
    url: image
  };
}

async function extractPinterest(link) {
  const parsed = new URL(link);

  const host = parsed.hostname.toLowerCase();

  if (
    host !== "pinterest.com" &&
    !host.endsWith(".pinterest.com") &&
    host !== "pin.it"
  ) {
    throw new Error("Only Pinterest links are supported.");
  }

  const response = await fetch(link, {
    redirect: "follow",
    headers: {
      "User-Agent":
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1",
      "Accept":
        "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9"
    }
  });

  if (!response.ok) {
    throw new Error("Pinterest page could not be opened.");
  }

  const finalUrl = new URL(response.url);

  if (
    finalUrl.hostname !== "pinterest.com" &&
    !finalUrl.hostname.endsWith(".pinterest.com")
  ) {
    throw new Error("Unexpected redirect destination.");
  }

  const html = await response.text();

  if (!html || html.length < 1000) {
    throw new Error("Pinterest returned an incomplete page.");
  }

  return findMedia(html);
}

async function publishMedia(media, env) {
  const response = await fetch(media.url, {
    headers: {
      "User-Agent": "Mozilla/5.0",
      "Referer": "https://www.pinterest.com/"
    }
  });

  if (!response.ok) {
    throw new Error("Could not download the media file.");
  }

  const blob = await response.blob();

  if (!blob.size) {
    throw new Error("Downloaded file is empty.");
  }

  const isVideo = media.type === "video";

  const maxSize = isVideo
    ? 50 * 1024 * 1024
    : 50 * 1024 * 1024;

  if (blob.size > maxSize) {
    throw new Error("Media exceeds Telegram's 50 MB upload limit.");
  }

  const form = new FormData();

  form.append("chat_id", env.CHANNEL_ID);
  form.append("caption", "New post");

  if (isVideo) {
    form.append("video", blob, "pinterest.mp4");

    const result = await fetch(
      `${API}/bot${env.BOT_TOKEN}/sendVideo`,
      {
        method: "POST",
        body: form
      }
    );

    const data = await result.json();

    if (!data.ok) {
      throw new Error(data.description || "Video upload failed.");
    }

    return;
  }

  if (blob.size <= 10 * 1024 * 1024) {
    form.append("photo", blob, "pinterest.jpg");

    const result = await fetch(
      `${API}/bot${env.BOT_TOKEN}/sendPhoto`,
      {
        method: "POST",
        body: form
      }
    );

    const data = await result.json();

    if (data.ok) return;
  }

  // Large images are sent as documents.
  const documentForm = new FormData();

  documentForm.append("chat_id", env.CHANNEL_ID);
  documentForm.append("caption", "New post");
  documentForm.append("document", blob, "pinterest-image");

  const result = await fetch(
    `${API}/bot${env.BOT_TOKEN}/sendDocument`,
    {
      method: "POST",
      body: documentForm
    }
  );

  const data = await result.json();

  if (!data.ok) {
    throw new Error(data.description || "Image upload failed.");
  }
}

async function handleMessage(message, env) {
  const chatId = message.chat.id;

  // Only the owner can use the bot.
  if (String(message.from?.id) !== String(env.OWNER_ID)) {
    return;
  }

  const text = message.text || message.caption || "";

  const match = text.match(
    /https?:\/\/(?:www\.)?(?:pinterest\.com|pin\.it)\/[^\s]+/i
  );

  if (!match) {
    await reply(env, chatId, "لطفاً فقط لینک Pinterest بفرست.");
    return;
  }

  try {
    const media = await extractPinterest(match[0]);

    await publishMedia(media, env);

    await reply(env, chatId, "✅ با موفقیت در کانال منتشر شد.");
  } catch (error) {
    console.error("Pinterest error:", error.message);

    await reply(
      env,
      chatId,
      "❌ دانلود یا انتشار ناموفق بود.\n" +
      error.message
    );
  }
}
<
