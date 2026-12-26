import { DurableObject } from "cloudflare:workers";

const API_PORT = 8000;
const CONTAINER_IDLE_TIMEOUT = 5 * 60 * 1000;
const BACKEND_PATHS = [
  "/health",
  "/openapi.json",
  "/docs",
  "/redoc",
  "/predict-disease",
  "/disease-library",
  "/symptom-options",
  "/diagnose-symptoms",
  "/recommend-crop",
  "/recommend-fertilizer",
  "/loans",
  "/chatbot",
  "/dataset",
];

export class Backend extends DurableObject {
  starting;

  constructor(ctx, env) {
    super(ctx, env);
    if (ctx.container.running) {
      void ctx.blockConcurrencyWhile(() =>
        ctx.container.setInactivityTimeout(CONTAINER_IDLE_TIMEOUT),
      );
    }
  }

  async fetch(request) {
    this.starting ??= this.startAndWaitForPort().finally(() => {
      this.starting = undefined;
    });
    await this.starting;

    const url = new URL(request.url);
    url.protocol = "http:";
    url.host = "container";
    const forwarded = new Request(url, request);
    forwarded.headers.delete("host");
    return this.ctx.container.getTcpPort(API_PORT).fetch(forwarded);
  }

  async startAndWaitForPort() {
    const container = this.ctx.container;
    await container.setInactivityTimeout(CONTAINER_IDLE_TIMEOUT);

    if (!container.running) {
      const env = this.env.GEMINI_API_KEY
        ? { GEMINI_API_KEY: this.env.GEMINI_API_KEY }
        : {};
      container.start({
        image: container.images.base,
        instance: "standard-1",
        enableInternet: true,
        env,
      });
    }

    const port = container.getTcpPort(API_PORT);
    let lastError;
    for (let attempt = 0; attempt < 120; attempt++) {
      try {
        const response = await port.fetch("http://container/health", {
          signal: AbortSignal.timeout(2000),
        });
        await response.body?.cancel();
        if (response.ok) return;
        throw new Error(`Backend health check returned ${response.status}`);
      } catch (error) {
        lastError = error;
        await scheduler.wait(500);
      }
    }

    throw new Error("Backend container did not become ready", {
      cause: lastError,
    });
  }
}

export class CommunityStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS community_posts (
        id TEXT PRIMARY KEY,
        author TEXT NOT NULL,
        crop TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        location TEXT NOT NULL,
        image TEXT,
        likes INTEGER NOT NULL DEFAULT 0,
        dislikes INTEGER NOT NULL DEFAULT 0,
        answers TEXT NOT NULL DEFAULT '[]',
        created_at REAL NOT NULL
      )
    `);
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path.startsWith("/uploads/community/") && request.method === "GET") {
      return this.getImage(path);
    }

    if (path === "/community/posts" && request.method === "GET") {
      return this.listPosts(url.searchParams);
    }

    if (path === "/community/posts" && request.method === "POST") {
      return this.createPost(request);
    }

    const match = path.match(/^\/community\/posts\/([^/]+)\/(vote|answers)$/);
    if (!match || request.method !== "POST") {
      return Response.json({ detail: "Not found" }, { status: 404 });
    }

    if (match[2] === "vote") return this.vote(match[1], request);
    return this.addAnswer(match[1], request);
  }

  listPosts(params) {
    const crop = (params.get("crop") || "").toLowerCase();
    const query = (params.get("q") || "").toLowerCase();
    const posts = this.ctx.storage.sql
      .exec("SELECT * FROM community_posts ORDER BY created_at DESC")
      .toArray()
      .map((row) => ({
        ...row,
        answers: JSON.parse(row.answers),
      }))
      .filter((post) => {
        if (crop && post.crop.toLowerCase() !== crop) return false;
        if (!query) return true;
        return [post.title, post.body, post.crop]
          .some((value) => value.toLowerCase().includes(query));
      });

    return Response.json({ posts });
  }

  async createPost(request) {
    const form = request.headers.get("content-type")?.includes("multipart/form-data")
      ? await request.formData()
      : null;
    const data = form
      ? {
          author: form.get("author"),
          crop: form.get("crop"),
          title: form.get("title"),
          body: form.get("body"),
          location: form.get("location"),
        }
      : await request.json();
    const title = String(data.title || "").trim();
    if (!title) {
      return Response.json({ detail: "Title is required" }, { status: 400 });
    }

    const id = crypto.randomUUID().replaceAll("-", "");
    const image = form?.get("image");
    let imageUrl = null;
    if (image && typeof image !== "string" && image.name) {
      const ext = image.name.includes(".")
        ? image.name.slice(image.name.lastIndexOf(".")).toLowerCase()
        : ".jpg";
      const contentTypes = {
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".png": "image/png",
        ".webp": "image/webp",
        ".gif": "image/gif",
      };
      if (!contentTypes[ext]) {
        return Response.json(
          { detail: "Only image files are allowed" },
          { status: 400 },
        );
      }

      const key = `${id}${ext}`;
      await this.storeImage(key, image, contentTypes[ext]);
      imageUrl = `/uploads/community/${key}`;
    }

    const post = {
      id,
      author: String(data.author || "").trim() || "Farmer",
      crop: String(data.crop || ""),
      title,
      body: String(data.body || "").trim(),
      location: String(data.location || "").trim() || "India",
      image: imageUrl,
      likes: 0,
      dislikes: 0,
      answers: [],
      created_at: Date.now() / 1000,
    };

    this.ctx.storage.sql.exec(
      `INSERT INTO community_posts
       (id, author, crop, title, body, location, image, likes, dislikes, answers, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, '[]', ?)`,
      post.id,
      post.author,
      post.crop,
      post.title,
      post.body,
      post.location,
      post.image,
      post.created_at,
    );

    return Response.json(post, { status: 201 });
  }

  async storeImage(key, image, contentType) {
    const bytes = new Uint8Array(await image.arrayBuffer());
    const chunkSize = 64 * 1024;
    const chunks = Math.ceil(bytes.length / chunkSize);

    for (let index = 0; index < chunks; index++) {
      const start = index * chunkSize;
      await this.ctx.storage.put(
        `image:${key}:${index}`,
        bytes.slice(start, start + chunkSize),
      );
    }
    await this.ctx.storage.put(`image:${key}:metadata`, { chunks, contentType });
  }

  async getImage(path) {
    const match = path.match(/^\/uploads\/community\/([0-9a-f]{32}\.(?:jpe?g|png|webp|gif))$/i);
    if (!match) return Response.json({ detail: "Not found" }, { status: 404 });

    const key = match[1];
    const metadata = await this.ctx.storage.get(`image:${key}:metadata`);
    if (!metadata) return Response.json({ detail: "Not found" }, { status: 404 });

    const chunks = await Promise.all(
      Array.from({ length: metadata.chunks }, (_, index) =>
        this.ctx.storage.get(`image:${key}:${index}`),
      ),
    );
    const headers = new Headers({
      "content-type": metadata.contentType,
      "cache-control": "public, max-age=31536000, immutable",
    });
    return new Response(new Blob(chunks), { headers });
  }

  async vote(id, request) {
    const post = this.findPost(id);
    if (!post) return Response.json({ detail: "Post not found" }, { status: 404 });

    const payload = await request.json();
    const column = payload.type === "up" ? "likes" : "dislikes";
    this.ctx.storage.sql.exec(
      `UPDATE community_posts SET ${column} = ${column} + 1 WHERE id = ?`,
      id,
    );
    const updated = this.findPost(id);
    return Response.json({ likes: updated.likes, dislikes: updated.dislikes });
  }

  async addAnswer(id, request) {
    const post = this.findPost(id);
    if (!post) return Response.json({ detail: "Post not found" }, { status: 404 });

    const payload = await request.json();
    const text = String(payload.text || "").trim();
    if (!text) {
      return Response.json({ detail: "Answer text is required" }, { status: 400 });
    }

    const answer = {
      id: crypto.randomUUID().replaceAll("-", ""),
      author: String(payload.author || "").trim() || "Farmer",
      text,
      created_at: Date.now() / 1000,
    };
    post.answers.push(answer);
    this.ctx.storage.sql.exec(
      "UPDATE community_posts SET answers = ? WHERE id = ?",
      JSON.stringify(post.answers),
      id,
    );
    return Response.json(answer);
  }

  findPost(id) {
    const row = this.ctx.storage.sql
      .exec("SELECT * FROM community_posts WHERE id = ?", id)
      .toArray()[0];
    return row ? { ...row, answers: JSON.parse(row.answers) } : null;
  }
}

async function handleMandi(request) {
  const source = new URL(request.url);
  const target = new URL(
    "https://api.data.gov.in/resource/9ef84268-d588-465a-a308-a864a43d0070",
  );
  target.search = source.search;
  return fetch(new Request(target, request));
}

async function handleCommunity(request, env) {
  return env.COMMUNITY_STORE.getByName("community").fetch(request);
}

function isBackendPath(path) {
  return BACKEND_PATHS.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);

    if (pathname === "/api/mandi") return handleMandi(request);
    if (pathname.startsWith("/community/posts")) return handleCommunity(request, env);
    if (pathname.startsWith("/uploads/community/")) {
      return env.COMMUNITY_STORE.getByName("community").fetch(request);
    }
    if (isBackendPath(pathname)) {
      return env.BACKEND.getByName("agricore-backend").fetch(request);
    }

    return env.ASSETS.fetch(request);
  },
};
