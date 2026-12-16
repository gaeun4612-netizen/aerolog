import { createClient } from "npm:@supabase/supabase-js@2";

const PROJECT_URL = Deno.env.get("SUPABASE_URL")!;
const SECRET_KEYS = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
const SERVICE_KEY = SECRET_KEYS.default ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!PROJECT_URL || !SERVICE_KEY) throw new Error("Supabase server credentials are unavailable.");

const supabase = createClient(PROJECT_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const BUCKET = "aerolog-images";
const MAX_BYTES = 8 * 1024 * 1024;
const HEADERS = {
  "User-Agent": "AEROLOG/1.0 (educational aircraft archive; image import)",
  "Accept": "application/json",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function cleanText(value: string) {
  return value
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function searchTermFromTitle(title: string) {
  return title
    .replace(/^\s*항공기\s*도감\s*[:：]?\s*/i, "")
    .split(/[—–|:：]/, 1)[0]
    .replace(/\([^)]*\)/g, " ")
    .trim();
}

async function wikiJson(url: URL) {
  const response = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error(`Wikimedia API returned HTTP ${response.status}`);
  return await response.json();
}

async function getCommonsInfo(fileTitle: string) {
  const url = new URL("https://commons.wikimedia.org/w/api.php");
  url.search = new URLSearchParams({
    action: "query",
    format: "json",
    formatversion: "2",
    titles: fileTitle.startsWith("File:") ? fileTitle : `File:${fileTitle}`,
    prop: "imageinfo",
    iiprop: "url|extmetadata",
    iiurlwidth: "1280",
  }).toString();
  const data = await wikiJson(url);
  const page = data?.query?.pages?.[0];
  if (!page || page.missing || !page.imageinfo?.[0]) return null;
  return { page, info: page.imageinfo[0] };
}

function isReusableLicense(metadata: Record<string, any>) {
  const license = cleanText(metadata?.LicenseShortName?.value ?? metadata?.UsageTerms?.value ?? "");
  return /\bCC\s*BY(?:-SA)?(?:\s|$)|\bCC0\b|public\s*domain|\bPD[-\s]|\bGFDL\b/i.test(license);
}

function isRelevantFile(fileTitle: string, searchTerm: string) {
  const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9가-힣]+/g, " ").trim();
  const file = normalize(fileTitle);
  const query = normalize(searchTerm);
  const tokens = query.split(/\s+/).filter((t) => t.length >= 2);
  if (tokens.length === 0) return false;
  const meaningful = tokens.filter((t) => !["항공기", "도감", "aircraft", "airliner", "fighter"].includes(t));
  const check = meaningful.length ? meaningful : tokens;
  return check.some((token) => file.includes(token));
}

async function findPageImage(searchTerm: string) {
  const aliases: Record<string, string> = {
    "보잉 747": "Boeing 747",
    "세스나 172": "Cessna 172",
    "에어버스 A380": "Airbus A380",
    "F-22 랩터": "Lockheed Martin F-22 Raptor",
    "F-22 Raptor": "Lockheed Martin F-22 Raptor",
    "V-22 오스프리": "Bell Boeing V-22 Osprey",
  };
  const terms = [searchTerm, ...(aliases[searchTerm] ? [aliases[searchTerm]] : [])];

  // Prefer the representative image from the matching Korean/English Wikipedia article.
  for (const term of terms) {
    for (const language of ["ko", "en"]) {
      const searchUrl = new URL(`https://${language}.wikipedia.org/w/api.php`);
      searchUrl.search = new URLSearchParams({
        action: "query", format: "json", list: "search", srsearch: term,
        srlimit: "5", utf8: "1",
      }).toString();
      const searchData = await wikiJson(searchUrl);
      const pages = searchData?.query?.search ?? [];
      for (const result of pages.slice(0, 4)) {
        const imageUrl = new URL(`https://${language}.wikipedia.org/w/api.php`);
        imageUrl.search = new URLSearchParams({
          action: "query", format: "json", redirects: "1",
          prop: "pageimages", piprop: "name", titles: result.title,
        }).toString();
        const imageData = await wikiJson(imageUrl);
        const page = Object.values(imageData?.query?.pages ?? {})[0] as any;
        const fileTitle = page?.pageimage;
        if (!fileTitle) continue;
        const commons = await getCommonsInfo(fileTitle);
        if (commons) {
          return { ...commons, articleTitle: result.title, searchTerm: term };
        }
      }
    }
  }

  // Fallback: search Commons itself, but only accept a filename clearly tied to the aircraft.
  for (const term of terms) {
    const searchUrl = new URL("https://commons.wikimedia.org/w/api.php");
    searchUrl.search = new URLSearchParams({
      action: "query", format: "json", list: "search",
      srnamespace: "6", srsearch: term, srlimit: "12", utf8: "1",
    }).toString();
    const data = await wikiJson(searchUrl);
    for (const result of (data?.query?.search ?? []).slice(0, 12)) {
      if (!isRelevantFile(result.title, term)) continue;
      const commons = await getCommonsInfo(result.title);
      if (commons) return { ...commons, articleTitle: null, searchTerm: term };
    }
  }
  throw new Error(`No matching Commons-hosted Wikipedia image found for "${searchTerm}"`);
}

function validImageBytes(bytes: Uint8Array, contentType: string) {
  if (contentType === "image/jpeg") return bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (contentType === "image/png") return bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  if (contentType === "image/webp") return bytes.length > 12 && String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP";
  return false;
}

async function importPost(postId: number) {
  const { data: post, error: postError } = await supabase
    .from("posts")
    .select("id,title,category,image_url,image_storage_path")
    .eq("id", postId)
    .maybeSingle();
  if (postError) throw postError;
  if (!post) throw new Error("Post not found.");
  if (post.category !== "Aircraft Archive") throw new Error("Only Aircraft Archive posts can use this importer.");
  if (post.image_storage_path) return { status: "already_imported", image_url: post.image_url };

  await supabase.from("posts").update({
    image_import_status: "processing",
    image_import_error: null,
  }).eq("id", postId);

  const searchTerm = searchTermFromTitle(post.title);
  if (!searchTerm) throw new Error("Could not extract aircraft name from the post title.");

  const candidate = await findPageImage(searchTerm);
  const metadata = candidate.info.extmetadata ?? {};
  if (!isReusableLicense(metadata)) {
    throw new Error(`Image license is not on the AEROLOG allow-list: ${cleanText(metadata?.LicenseShortName?.value ?? "unknown")}`);
  }

  const artist = cleanText(metadata?.Artist?.value ?? "");
  const credit = artist || cleanText(metadata?.Credit?.value ?? "") || "Wikimedia Commons";
  const license = cleanText(metadata?.LicenseShortName?.value ?? metadata?.UsageTerms?.value ?? "");
  const licenseUrl = cleanText(metadata?.LicenseUrl?.value ?? "");
  const fileTitle = candidate.page.title as string;
  const imageUrl = candidate.info.thumburl ?? candidate.info.url;
  const imageHost = new URL(imageUrl).hostname;
  if (!(imageHost === "wikimedia.org" || imageHost.endsWith(".wikimedia.org"))) {
    throw new Error("Image URL host is not an approved Wikimedia host.");
  }

  const imageResponse = await fetch(imageUrl, {
    headers: { "User-Agent": HEADERS["User-Agent"] },
    redirect: "follow",
    signal: AbortSignal.timeout(20000),
  });
  if (!imageResponse.ok) throw new Error(`Image file returned HTTP ${imageResponse.status}`);
  const contentType = (imageResponse.headers.get("content-type") ?? "").split(";")[0].toLowerCase();
  if (!["image/jpeg", "image/png", "image/webp"].includes(contentType)) {
    throw new Error(`Unexpected image Content-Type: ${contentType || "missing"}`);
  }
  const buffer = new Uint8Array(await imageResponse.arrayBuffer());
  if (buffer.length === 0 || buffer.length > MAX_BYTES || !validImageBytes(buffer, contentType)) {
    throw new Error("Downloaded image is empty, too large, or has an invalid file signature.");
  }

  const extension = contentType === "image/jpeg" ? "jpg" : contentType.split("/")[1];
  const path = `aircraft-archive/${postId}.${extension}`;
  const { error: uploadError } = await supabase.storage.from(BUCKET).upload(path, buffer, {
    contentType,
    cacheControl: "31536000",
    upsert: true,
  });
  if (uploadError) throw uploadError;

  const { data: publicUrl } = supabase.storage.from(BUCKET).getPublicUrl(path);
  const publicResponse = await fetch(publicUrl.publicUrl, { method: "HEAD", signal: AbortSignal.timeout(12000) });
  if (!publicResponse.ok) throw new Error(`Uploaded Storage file failed its public HEAD check: HTTP ${publicResponse.status}`);
  const storedType = (publicResponse.headers.get("content-type") ?? "").split(";")[0].toLowerCase();
  if (storedType !== contentType) throw new Error("Stored image Content-Type did not match the uploaded file.");

  const sourceTitle = (fileTitle.startsWith("File:") ? fileTitle : `File:${fileTitle}`).replace(/ /g, "_");
  const sourceUrl = `https://commons.wikimedia.org/wiki/${encodeURIComponent(sourceTitle).replace(/%3A/gi, ":").replace(/%2F/gi, "/")}`;
  const imageCredit = `${credit} / Wikimedia Commons${candidate.articleTitle ? ` · Wikipedia: ${candidate.articleTitle}` : ""}`;
  const { error: updateError } = await supabase.from("posts").update({
    image_url: publicUrl.publicUrl,
    image_credit: imageCredit,
    image_source_url: sourceUrl,
    image_license: license,
    image_source_file_title: fileTitle,
    image_storage_path: path,
    image_import_status: "completed",
    image_import_error: null,
  }).eq("id", postId);
  if (updateError) throw updateError;

  return {
    status: "completed",
    post_id: postId,
    aircraft: searchTerm,
    file_title: fileTitle,
    image_url: publicUrl.publicUrl,
    credit: imageCredit,
    license,
    license_url: licenseUrl,
    file_size: buffer.length,
    content_type: contentType,
  };
}

Deno.serve(async (request: Request) => {
  if (request.method === "GET") {
    return json({ service: "aerolog-image-ingest", status: "ready" });
  }
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);

  // Gateway keys are supplied separately; this token is only for the DB webhook.
  const token = request.headers.get("x-aerolog-ingest-token") ?? "";
  if (!token) return json({ error: "Unauthorized" }, 401);
  const { data: valid, error: authError } = await supabase.rpc("validate_aerolog_ingest_token", { p_token: token });
  if (authError || valid !== true) return json({ error: "Unauthorized" }, 401);

  let postId: number;
  try {
    const body = await request.json();
    postId = Number(body?.post_id);
    if (!Number.isSafeInteger(postId) || postId <= 0) return json({ error: "A positive post_id is required." }, 400);
  } catch {
    return json({ error: "Invalid JSON body." }, 400);
  }

  try {
    const result = await importPost(postId);
    return json(result);
  } catch (error) {
    console.error("AEROLOG image import failed", error);
    const message = error instanceof Error ? error.message : JSON.stringify(error);
    await supabase.from("posts").update({
      image_import_status: "failed",
      image_import_error: message.slice(0, 1000),
    }).eq("id", postId);
    return json({ error: message, post_id: postId }, 422);
  }
});
