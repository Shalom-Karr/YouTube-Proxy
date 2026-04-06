// worker.js
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const workerOrigin = `${url.protocol}//${url.host}`;

    // 1. Handle CORS Preflight for YouTube's API (Innertube)
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS, PUT, PATCH, DELETE",
          "Access-Control-Allow-Headers": "*",
          "Access-Control-Max-Age": "86400"
        }
      });
    }

    // 2. Determine Target URL
    // If no ?url= is specified, assume the user is navigating directly 
    // (e.g., clicking a link to /watch?v=... or searching /results?search_query=...)
    let targetUrlStr = url.searchParams.get("url");
    if (!targetUrlStr) {
      targetUrlStr = "https://www.youtube.com" + url.pathname + url.search;
    }

    try {
      const targetUrl = new URL(targetUrlStr);

      // 3. Modify Request Headers to mimic a direct connection
      const modifiedHeaders = new Headers(request.headers);
      modifiedHeaders.set("Origin", targetUrl.origin);
      modifiedHeaders.set("Referer", targetUrl.origin);
      modifiedHeaders.set("Host", targetUrl.host);
      // Remove headers that expose the proxy
      modifiedHeaders.delete("cf-connecting-ip");
      modifiedHeaders.delete("x-forwarded-for");
      modifiedHeaders.delete("x-real-ip");

      // 4. Fetch from YouTube
      const response = await fetch(targetUrlStr, {
        method: request.method,
        headers: modifiedHeaders,
        body: request.method !== "GET" && request.method !== "HEAD" ? request.body : undefined,
        redirect: "manual" // Important: intercept redirects so user stays on proxy
      });

      // 5. Modify Response Headers
      let newHeaders = new Headers(response.headers);
      newHeaders.set("Access-Control-Allow-Origin", "*");
      newHeaders.set("Access-Control-Expose-Headers", "*");
      newHeaders.delete("Content-Security-Policy");
      newHeaders.delete("Content-Security-Policy-Report-Only");
      newHeaders.delete("X-Frame-Options");
      newHeaders.delete("Strict-Transport-Security");

      // Catch YouTube trying to redirect us out of the proxy
      if (newHeaders.has("Location")) {
        const loc = newHeaders.get("Location");
        if (loc.startsWith("http")) {
          newHeaders.set("Location", `${workerOrigin}/?url=${encodeURIComponent(loc)}`);
        } else {
          newHeaders.set("Location", `${workerOrigin}${loc}`);
        }
        return new Response(null, { status: response.status, headers: newHeaders });
      }

      // 6. Rewrite HTML and JSON content (The magic that makes links/search work)
      const contentType = response.headers.get("Content-Type") || "";

      // Only rewrite text-based responses. Let video/audio streams pass untouched!
      if (contentType.includes("text/") || contentType.includes("application/json") || contentType.includes("javascript")) {
        
        // Cloudflare automatically decompresses the body when we call .text().
        // We must remove the encoding header so the browser doesn't fail trying to decompress plain text.
        newHeaders.delete("Content-Encoding");
        
        let text = await response.text();

        // A. Fix base YouTube URLs (Makes clicking links and searching work)
        text = text.replace(/https:\/\/www\.youtube\.com/g, workerOrigin);
        // Fix JSON escaped base URLs
        text = text.replace(/https:\\\/\\\/www\.youtube\.com/g, workerOrigin.replace(/\//g, '\\/'));

        // B. Route Video Streams (googlevideo.com) through the proxy
        text = text.replace(/https:\/\/[a-zA-Z0-9-.]+\.googlevideo\.com/g, (match) => {
          return `${workerOrigin}/?url=${encodeURIComponent(match)}`;
        });
        // Handle JSON escaped googlevideo URLs (Crucial for video playback)
        text = text.replace(/https:\\\/\\\/[a-zA-Z0-9-.]+\.googlevideo\.com/g, (match) => {
          const unescaped = match.replace(/\\\//g, '/');
          const proxyUrl = `${workerOrigin}/?url=${encodeURIComponent(unescaped)}`;
          return proxyUrl.replace(/\//g, '\\/'); // escape it back for JSON
        });

        // C. Route Thumbnails & Avatars (ytimg.com / ggpht.com)
        text = text.replace(/https:\/\/[a-zA-Z0-9-.]+\.(ytimg|ggpht)\.com/g, (match) => {
          return `${workerOrigin}/?url=${encodeURIComponent(match)}`;
        });
        text = text.replace(/https:\\\/\\\/[a-zA-Z0-9-.]+\.(ytimg|ggpht)\.com/g, (match) => {
          const unescaped = match.replace(/\\\//g, '/');
          const proxyUrl = `${workerOrigin}/?url=${encodeURIComponent(unescaped)}`;
          return proxyUrl.replace(/\//g, '\\/');
        });

        return new Response(text, { status: response.status, headers: newHeaders });
      }

      // 7. Pass binary data (Video streaming) directly to the user
      return new Response(response.body, { status: response.status, headers: newHeaders });

    } catch (e) {
      return new Response("Proxy Error: " + e.message, { status: 500 });
    }
  }
};
