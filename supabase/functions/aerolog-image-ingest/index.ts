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


function xmlText(value: string) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function createOriginalDiagram(post: { title: string; content?: string; category: string }) {
  const title = xmlText(post.title).slice(0, 110);
  const summary = xmlText((post.content ?? "").replace(/\s+/g, " ").slice(0, 115));
  const baseStart = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="552" viewBox="0 0 1000 460" role="img" aria-label="${title}">
  <defs>
    <marker id="arrow" markerWidth="9" markerHeight="9" refX="7" refY="3" orient="auto"><path d="M0 0 L8 3 L0 6" fill="none" stroke="#397fa6" stroke-width="1.4"/></marker>
    <linearGradient id="panel" x1="0" x2="1" y1="0" y2="1"><stop offset="0" stop-color="#f8fbfd"/><stop offset="1" stop-color="#eaf2f7"/></linearGradient>
  </defs>
  <rect width="1000" height="460" rx="24" fill="url(#panel)"/>
  <text x="54" y="58" font-family="Noto Sans KR, Arial, sans-serif" font-size="27" font-weight="700" fill="#1d3545">${title}</text>
  <text x="56" y="91" font-family="Noto Sans KR, Arial, sans-serif" font-size="14" fill="#637986">${summary}</text>`;
  const baseEnd = `<text x="56" y="425" font-family="Arial, sans-serif" font-size="12" letter-spacing="1.5" fill="#6f8795">AEROLOG · ORIGINAL ENGINEERING DIAGRAM</text></svg>`;
  const lower = (post.title + " " + (post.content ?? "")).toLowerCase();
  let key = "aircraft-structure";
  let body = "";

  if (post.category === "Aircraft Design" && lower.includes("복합재")) {
    key = "composite-laminate";
    body = `
      <text x="82" y="142" font-family="Noto Sans KR,Arial,sans-serif" font-size="17" fill="#37586b">적층 방향에 따른 하중 분담</text>
      <g stroke="#6c8797" stroke-width="2">
        <path d="M150 188 L610 188 L700 232 L240 232Z" fill="#9ec2d4"/>
        <path d="M150 238 L610 238 L700 282 L240 282Z" fill="#c1d8e4"/>
        <path d="M150 288 L610 288 L700 332 L240 332Z" fill="#93b6ca"/>
        <path d="M150 338 L610 338 L700 382 L240 382Z" fill="#d3e2e9"/>
      </g>
      <g font-family="Arial,sans-serif" font-size="19" font-weight="700" fill="#244a61">
        <text x="755" y="218">0°</text><text x="755" y="268">+45°</text><text x="755" y="318">−45°</text><text x="755" y="368">90°</text>
      </g>
      <g stroke="#397fa6" stroke-width="2" fill="none" marker-end="url(#arrow)">
        <path d="M110 210 L110 360"/><path d="M855 205 L855 355"/>
      </g>
      <text x="82" y="390" font-family="Noto Sans KR,Arial,sans-serif" font-size="13" fill="#597486">층별 섬유 방향을 조합해 강성·강도 특성을 설계</text>`;
  } else if (post.category === "Aircraft Design") {
    key = (post.title.toLowerCase().includes("세미모노코크") || post.title.toLowerCase().includes("동체"))
      ? "semi-monocoque-fuselage"
      : (lower.includes("날개") ? "wing-internal-structure" : "semi-monocoque-fuselage");
    body = `
      <text x="82" y="145" font-family="Noto Sans KR,Arial,sans-serif" font-size="17" fill="#37586b">동체 외피와 내부 보강재의 하중 분담</text>
      <path d="M145 230 Q175 165 260 165 L710 165 Q795 165 835 230 Q795 295 710 295 L260 295 Q175 295 145 230Z" fill="#d4e5ed" stroke="#66899e" stroke-width="3"/>
      <g stroke="#4a88a8" stroke-width="7" fill="none">
        <path d="M210 177 Q185 230 210 283 M300 169 Q275 230 300 291 M390 166 Q365 230 390 294 M480 166 Q455 230 480 294 M570 166 Q545 230 570 294 M660 166 Q635 230 660 294 M750 178 Q725 230 750 282"/>
      </g>
      <g stroke="#d38b45" stroke-width="5"><path d="M205 203 L770 203 M190 230 L800 230 M205 257 L770 257"/></g>
      <g stroke="#397fa6" stroke-width="2" fill="none" marker-end="url(#arrow)"><path d="M90 230 L170 230"/><path d="M900 230 L820 230"/></g>
      <g font-family="Noto Sans KR,Arial,sans-serif" font-size="15" fill="#31566d">
        <text x="180" y="135">외피 (Skin)</text><text x="420" y="145">프레임 (Frame)</text><text x="660" y="135">스트링거 (Stringer)</text>
      </g>
      <g stroke="#54798e" stroke-width="1.5" fill="none"><path d="M245 142 L245 175"/><path d="M475 151 L475 169"/><path d="M720 142 L720 200"/></g>
      <text x="350" y="350" font-family="Noto Sans KR,Arial,sans-serif" font-size="15" fill="#597486">외피의 막응력 + 프레임의 단면 유지 + 스트링거의 축하중 분담</text>`;
  } else if (post.category === "Aerodynamics") {
    key = "boundary-layer-airfoil";
    body = `
      <text x="82" y="145" font-family="Noto Sans KR,Arial,sans-serif" font-size="17" fill="#37586b">표면을 따라 성장하는 경계층</text>
      <path d="M135 285 Q380 170 835 260 Q585 330 135 285Z" fill="#c0d9e6" stroke="#648ba2" stroke-width="3"/>
      <g stroke="#3e91bb" stroke-width="2.5" fill="none"><path d="M80 190 Q430 135 895 160"/><path d="M80 220 Q420 185 895 195"/><path d="M80 250 Q415 235 895 238"/></g>
      <path d="M135 285 Q430 130 835 260" fill="none" stroke="#d28b45" stroke-width="2.5" stroke-dasharray="7 6"/>
      <g stroke="#397fa6" stroke-width="2" fill="none" marker-end="url(#arrow)"><path d="M155 165 L240 165"/><path d="M640 125 L720 125"/></g>
      <g font-family="Noto Sans KR,Arial,sans-serif" font-size="15" fill="#31566d"><text x="145" y="154">자유류</text><text x="675" y="115">유동 방향</text><text x="705" y="305">경계층 두께 증가</text></g>
      <path d="M715 290 L680 260" stroke="#54798e" stroke-width="1.5" fill="none"/>
      <text x="180" y="365" font-family="Noto Sans KR,Arial,sans-serif" font-size="15" fill="#597486">속도 구배와 점성 효과가 표면 마찰 항력·박리 거동에 영향</text>`;
  } else if (post.category === "Propulsion") {
    key = "turbofan-flow-path";
    body = `
      <text x="82" y="145" font-family="Noto Sans KR,Arial,sans-serif" font-size="17" fill="#37586b">터보팬 엔진의 에너지 변환 흐름</text>
      <g stroke="#62879a" stroke-width="2">
        <rect x="130" y="195" width="150" height="112" rx="14" fill="#c4dce8"/>
        <rect x="315" y="195" width="145" height="112" rx="14" fill="#b5d1df"/>
        <rect x="495" y="195" width="145" height="112" rx="14" fill="#f0d1a8"/>
        <rect x="675" y="195" width="125" height="112" rx="14" fill="#c5d8e2"/>
      </g>
      <g font-family="Noto Sans KR,Arial,sans-serif" font-size="17" font-weight="700" fill="#284c62" text-anchor="middle">
        <text x="205" y="255">팬</text><text x="388" y="255">압축기</text><text x="567" y="255">연소기</text><text x="737" y="255">터빈</text>
      </g>
      <g stroke="#397fa6" stroke-width="3" fill="none" marker-end="url(#arrow)"><path d="M70 250 L125 250"/><path d="M282 250 L308 250"/><path d="M462 250 L488 250"/><path d="M642 250 L668 250"/><path d="M805 250 L890 250"/></g>
      <g font-family="Noto Sans KR,Arial,sans-serif" font-size="14" fill="#597486"><text x="70" y="230">공기</text><text x="820" y="230">배기</text><text x="355" y="350">압축 → 연소 → 팽창으로 터빈과 팬을 구동</text></g>`;
  } else if (post.category === "Flight Control") {
    key = "feedback-flight-control-loop";
    body = `
      <text x="82" y="145" font-family="Noto Sans KR,Arial,sans-serif" font-size="17" fill="#37586b">폐루프 비행제어 시스템</text>
      <g stroke="#64899e" stroke-width="2">
        <rect x="75" y="205" width="155" height="82" rx="14" fill="#d9e8ef"/>
        <rect x="285" y="205" width="155" height="82" rx="14" fill="#c4dce8"/>
        <rect x="495" y="205" width="155" height="82" rx="14" fill="#f2dfc7"/>
        <rect x="705" y="205" width="190" height="82" rx="14" fill="#c8dbe5"/>
      </g>
      <g font-family="Noto Sans KR,Arial,sans-serif" font-size="17" font-weight="700" fill="#284c62" text-anchor="middle">
        <text x="152" y="253">목표값</text><text x="362" y="253">제어기</text><text x="572" y="253">구동기</text><text x="800" y="253">항공기</text>
      </g>
      <g stroke="#397fa6" stroke-width="3" fill="none" marker-end="url(#arrow)"><path d="M230 246 L278 246"/><path d="M440 246 L488 246"/><path d="M650 246 L698 246"/><path d="M800 290 L800 355 L360 355 L360 295"/></g>
      <rect x="285" y="330" width="150" height="50" rx="12" fill="#e5edf2" stroke="#64899e" stroke-width="2"/>
      <text x="360" y="361" font-family="Noto Sans KR,Arial,sans-serif" font-size="15" text-anchor="middle" fill="#284c62">센서 피드백</text>
      <text x="540" y="400" font-family="Noto Sans KR,Arial,sans-serif" font-size="14" fill="#597486">오차 계산 → 조종면 명령 → 기체 응답 → 센서 측정</text>`;
  } else {
    throw new Error(`No original diagram template configured for ${post.category}`);
  }
  return { key, svg: baseStart + body + baseEnd };
}

async function importOriginalDiagram(postId: number, post: { title: string; content?: string; category: string }) {
  const diagram = createOriginalDiagram(post);
  const bytes = new TextEncoder().encode(diagram.svg);
  if (bytes.length > 512 * 1024 || !diagram.svg.startsWith('<svg') && !diagram.svg.includes('<svg ')) {
    throw new Error("Generated diagram failed SVG validation.");
  }
  const path = `original-diagrams/${postId}.svg`;
  const { error: uploadError } = await supabase.storage.from(BUCKET).upload(path, bytes, {
    contentType: "image/svg+xml",
    cacheControl: "31536000",
    upsert: true,
  });
  if (uploadError) throw uploadError;

  const { data: publicUrl } = supabase.storage.from(BUCKET).getPublicUrl(path);
  const publicResponse = await fetch(publicUrl.publicUrl, { method: "HEAD", signal: AbortSignal.timeout(12000) });
  if (!publicResponse.ok) throw new Error(`Generated Storage diagram failed its public HEAD check: HTTP ${publicResponse.status}`);
  const storedType = (publicResponse.headers.get("content-type") ?? "").split(";")[0].toLowerCase();
  if (storedType !== "image/svg+xml") throw new Error("Stored diagram Content-Type did not match SVG.");
  const { error: updateError } = await supabase.from("posts").update({
    image_url: publicUrl.publicUrl,
    image_credit: "AEROLOG 자체 제작 도해",
    image_source_url: null,
    image_license: "AEROLOG 자체 제작",
    image_source_file_title: `AEROLOG diagram: ${diagram.key}`,
    image_storage_path: path,
    image_import_status: "completed",
    image_import_error: null,
  }).eq("id", postId);
  if (updateError) throw updateError;
  return { status: "completed", post_id: postId, diagram: diagram.key, image_url: publicUrl.publicUrl, content_type: storedType };
}

async function importPost(postId: number) {
  const { data: post, error: postError } = await supabase
    .from("posts")
    .select("id,title,category,content,image_url,image_storage_path")
    .eq("id", postId)
    .maybeSingle();
  if (postError) throw postError;
  if (!post) throw new Error("Post not found.");
  if (post.category !== "Aircraft Archive") {
    if (!["Aircraft Design", "Aerodynamics", "Propulsion", "Flight Control"].includes(post.category)) {
      throw new Error(`Unsupported AEROLOG image category: ${post.category}`);
    }
    return await importOriginalDiagram(postId, post);
  }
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
