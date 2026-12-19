const express = require("express");
const cors = require("cors");
const multer = require("multer");
const crypto = require("crypto");
const { createClient } = require("@supabase/supabase-js");

const app = express();
app.use(cors());
app.use(express.json({ limit: "2mb" }));

const SUPABASE_URL = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
const SUPABASE_KEY = (
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_SECRET_KEY ||
  ""
).trim();
const SUPABASE_ANON_KEY = (process.env.SUPABASE_ANON_KEY || SUPABASE_KEY).trim();
const GROQ_API_KEY = (process.env.GROQ_API_KEY || "").trim();
const GROQ_MODEL = (process.env.GROQ_MODEL || "llama-3.3-70b-versatile").trim();

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY");
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 150 * 1024 * 1024 }
});

const isZipApk = (buf) =>
  buf &&
  buf.length >= 4 &&
  buf[0] === 0x50 &&
  buf[1] === 0x4b &&
  buf[2] === 0x03 &&
  buf[3] === 0x04;

const toSlug = (input, fallback = "app") =>
  String(input || fallback)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || `${fallback}-${Date.now()}`;

const isValidHttpUrl = (val) => {
  if (!val) return false;
  try {
    const u = new URL(String(val).trim());
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
};

function extractBearerToken(req) {
  const auth = req.headers.authorization || "";
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

async function verifyOAuthUser(req, res, next) {
  try {
    const token = extractBearerToken(req);
    if (!token) {
      return res.status(401).json({ error: "Missing Bearer token. Sign in with Google or GitHub." });
    }

    const resp = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: {
        Authorization: `Bearer ${token}`,
        apikey: SUPABASE_ANON_KEY
      }
    });

    if (!resp.ok) {
      return res.status(401).json({ error: "Invalid or expired Google/GitHub session token." });
    }

    const authUser = await resp.json();
    const provider =
      authUser?.app_metadata?.provider ||
      authUser?.identities?.[0]?.provider ||
      "oauth";

    if (!["google", "github", "oauth"].includes(provider)) {
      return res.status(403).json({ error: `Unsupported auth provider: ${provider}` });
    }

    const fullName =
      authUser?.user_metadata?.full_name ||
      authUser?.user_metadata?.user_name ||
      authUser?.user_metadata?.name ||
      "";

    const { data: existingProfile, error: pErr } = await supabase
      .from("profiles")
      .select("*")
      .eq("id", authUser.id)
      .maybeSingle();

    if (pErr) {
      return res.status(500).json({ error: `Profile lookup failed: ${pErr.message}` });
    }

    let profile = existingProfile;
    if (!profile) {
      const { data: created, error: cErr } = await supabase
        .from("profiles")
        .insert({
          id: authUser.id,
          email: authUser.email || null,
          full_name: fullName,
          provider,
          role: "user",
          dev_status: "none"
        })
        .select()
        .single();
      if (cErr) {
        return res.status(500).json({ error: `Profile create failed: ${cErr.message}` });
      }
      profile = created;
    }

    req.authUser = authUser;
    req.profile = profile;
    next();
  } catch (err) {
    res.status(500).json({ error: `Auth verification error: ${err.message}` });
  }
}

function requireApprovedDeveloper(req, res, next) {
  const p = req.profile;
  if (!p) {
    return res.status(401).json({ error: "Authentication required" });
  }
  const allowed =
    p.role === "admin" ||
    (p.role === "developer" && p.dev_status === "approved");

  if (!allowed) {
    return res.status(403).json({
      error: "Approved developer account required before uploading APKs",
      role: p.role,
      dev_status: p.dev_status
    });
  }
  next();
}

function heuristicScreening({ purpose, expectedApps, genres, devType, pastGames, portfolioUrl }) {
  let score = 35;
  const reasons = [];

  const cleanPurpose = String(purpose || "").trim();
  const cleanPast = String(pastGames || "").trim();
  const appsCount = Number(expectedApps) || 1;
  const genreList = Array.isArray(genres) ? genres.filter(Boolean) : [];

  if (cleanPurpose.length >= 25) {
    score += 15;
    reasons.push("Clear publishing purpose provided");
  } else {
    score -= 10;
    reasons.push("Purpose description is too short");
  }

  if (cleanPast.length >= 12) {
    score += 20;
    reasons.push("Prior game/project history documented");
  } else {
    score -= 15;
    reasons.push("Missing or vague prior project history");
  }

  if (genreList.length >= 1) {
    score += 10;
    reasons.push(`Target genres specified (${genreList.join(", ")})`);
  } else {
    reasons.push("No target genres selected");
  }

  if (["solo", "indie_studio", "studio"].includes(devType)) {
    score += 10;
    reasons.push(`Developer tier verified: ${devType}`);
  }

  if (appsCount >= 1 && appsCount <= 50) {
    score += 5;
    reasons.push(`Expected app volume (${appsCount}) is realistic`);
  } else {
    score -= 15;
    reasons.push(`Unusual expected app count (${appsCount})`);
  }

  if (isValidHttpUrl(portfolioUrl)) {
    score += 10;
    reasons.push("Valid portfolio/repository URL provided");
  }

  const spamPattern = /(hack|cheat|mod apk|crack|pirate|malware|stealer|phish)/i;
  if (spamPattern.test(`${cleanPurpose} ${cleanPast}`)) {
    score = Math.min(score, 20);
    reasons.push("Flagged high-risk or unauthorized APK keywords");
  }

  score = Math.max(0, Math.min(100, Math.round(score)));

  let verdict = "needs_review";
  if (score >= 75) verdict = "approved";
  else if (score < 35) verdict = "rejected";

  return { ai_score: score, ai_verdict: verdict, ai_reasons: reasons };
}

async function runAIScreening(input) {
  const fallback = heuristicScreening(input);
  if (!GROQ_API_KEY) return fallback;

  try {
    const prompt = [
      "You are a strict app store developer trust & safety reviewer.",
      "Evaluate the application and return ONLY strict JSON with keys:",
      'score (0-100 int), verdict ("approved" | "needs_review" | "rejected"), reasons (array of short strings).',
      "Application data:",
      JSON.stringify(input)
    ].join("\n");

    const resp = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${GROQ_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: GROQ_MODEL,
        temperature: 0.1,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: "Return valid JSON only." },
          { role: "user", content: prompt }
        ]
      })
    });

    if (!resp.ok) return fallback;
    const data = await resp.json();
    const raw = data?.choices?.[0]?.message?.content || "";
    const parsed = JSON.parse(raw);

    const ai_score = Math.max(0, Math.min(100, Number(parsed.score) || fallback.ai_score));
    const ai_verdict = ["approved", "needs_review", "rejected"].includes(parsed.verdict)
      ? parsed.verdict
      : fallback.ai_verdict;
    const ai_reasons =
      Array.isArray(parsed.reasons) && parsed.reasons.length
        ? parsed.reasons.map(String).slice(0, 6)
        : fallback.ai_reasons;

    return { ai_score, ai_verdict, ai_reasons };
  } catch {
    return fallback;
  }
}

async function uploadShotsToBucket(slug, files = []) {
  const urls = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const ext =
      (file.originalname.split(".").pop() || "png")
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "") || "png";
    const filePath = `${slug}/shot-${Date.now()}-${i}.${ext}`;
    const { error } = await supabase.storage
      .from("shots")
      .upload(filePath, file.buffer, {
        contentType: file.mimetype || "image/png",
        upsert: true
      });
    if (!error) {
      const { data } = supabase.storage.from("shots").getPublicUrl(filePath);
      if (data?.publicUrl) urls.push(data.publicUrl);
    }
  }
  return urls;
}

app.get("/", (_req, res) => {
  res.send("MonoAPK API is running");
});

app.get("/api/me", verifyOAuthUser, async (req, res) => {
  const { data: latestApp } = await supabase
    .from("developer_applications")
    .select("*")
    .eq("user_id", req.profile.id)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  res.json({
    profile: req.profile,
    latest_application: latestApp || null
  });
});

app.post("/api/dev-apply", verifyOAuthUser, async (req, res) => {
  try {
    const {
      purpose,
      expected_apps,
      genres,
      dev_type,
      past_games,
      portfolio_url
    } = req.body || {};

    const expectedApps = Number(expected_apps) || 1;
    const genreList = Array.isArray(genres)
      ? genres.map((g) => String(g).trim()).filter(Boolean)
      : String(genres || "")
          .split(",")
          .map((g) => g.trim())
          .filter(Boolean);

    if (!purpose || !past_games || !["solo", "indie_studio", "studio"].includes(dev_type)) {
      return res.status(400).json({
        error: "Required: purpose, past_games, and dev_type (solo | indie_studio | studio)"
      });
    }

    const screening = await runAIScreening({
      purpose,
      expectedApps,
      genres: genreList,
      devType: dev_type,
      pastGames: past_games,
      portfolioUrl: portfolio_url || ""
    });

    const appStatus =
      screening.ai_verdict === "approved"
        ? "approved"
        : screening.ai_verdict === "rejected"
          ? "rejected"
          : "pending";

    const { data: application, error: appErr } = await supabase
      .from("developer_applications")
      .insert({
        user_id: req.profile.id,
        purpose: String(purpose).trim(),
        expected_apps: Math.max(1, expectedApps),
        genres: genreList,
        dev_type,
        past_games: String(past_games).trim(),
        portfolio_url: isValidHttpUrl(portfolio_url) ? String(portfolio_url).trim() : null,
        ai_score: screening.ai_score,
        ai_verdict: screening.ai_verdict,
        ai_reasons: screening.ai_reasons,
        status: appStatus,
        reviewed_at: appStatus === "pending" ? null : new Date().toISOString()
      })
      .select()
      .single();

    if (appErr) {
      return res.status(500).json({ error: appErr.message });
    }

    const nextRole = appStatus === "approved" ? "developer" : req.profile.role;
    const nextDevStatus =
      appStatus === "approved"
        ? "approved"
        : appStatus === "rejected"
          ? "rejected"
          : "pending";

    const { data: updatedProfile, error: profErr } = await supabase
      .from("profiles")
      .update({
        role: nextRole,
        dev_status: nextDevStatus,
        updated_at: new Date().toISOString()
      })
      .eq("id", req.profile.id)
      .select()
      .single();

    if (profErr) {
      return res.status(500).json({ error: profErr.message });
    }

    res.status(201).json({
      application,
      profile: updatedProfile
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/games", async (_req, res) => {
  try {
    const { data, error } = await supabase
      .from("games")
      .select("*")
      .order("created_at", { ascending: false });

    if (error) return res.status(500).json({ error: error.message });

    const rows = (data || []).filter(
      (g) => !g.scan_status || g.scan_status === "clean"
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/games/:slug", async (req, res) => {
  try {
    const { slug } = req.params;
    const { data: game, error } = await supabase
      .from("games")
      .select("*")
      .eq("slug", slug)
      .single();

    if (error || !game) return res.status(404).json({ error: "Game not found" });

    const { data: reviews } = await supabase
      .from("reviews")
      .select("*")
      .eq("game_slug", slug)
      .order("created_at", { ascending: false });

    res.json({ ...game, reviews: reviews || [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post(
  "/api/upload",
  verifyOAuthUser,
  requireApprovedDeveloper,
  upload.fields([
    { name: "apk", maxCount: 1 },
    { name: "shots", maxCount: 8 }
  ]),
  async (req, res) => {
    try {
      const {
        name,
        developer,
        category,
        package_id,
        version,
        min_os,
        description,
        download_url
      } = req.body;

      const apkFile = req.files?.apk?.[0];
      const shotFiles = req.files?.shots || [];
      const externalUrl = isValidHttpUrl(download_url) ? String(download_url).trim() : null;

      if (!name || !package_id || !version || (!apkFile && !externalUrl)) {
        return res.status(400).json({
          error: "Missing name, package_id, version, or apk file / valid download_url"
        });
      }

      const slug = toSlug(name, "game");
      let apk_path = null;
      let sha256 = null;
      let size_mb = Number(req.body.size_mb) || 0;

      if (apkFile) {
        if (!isZipApk(apkFile.buffer)) {
          return res
            .status(400)
            .json({ error: "Invalid APK structure (not a valid ZIP/APK)" });
        }

        sha256 = crypto
          .createHash("sha256")
          .update(apkFile.buffer)
          .digest("hex");
        size_mb = Number((apkFile.size / (1024 * 1024)).toFixed(2));
        apk_path = `${slug}/${slug}-v${version}.apk`;

        const { error: apkErr } = await supabase.storage
          .from("apks")
          .upload(apk_path, apkFile.buffer, {
            contentType: "application/vnd.android.package-archive",
            upsert: true
          });

        if (apkErr) {
          return res
            .status(500)
            .json({ error: `APK upload failed: ${apkErr.message}` });
        }
      }

      const shotUrls = await uploadShotsToBucket(slug, shotFiles);

      const payload = {
        slug,
        owner_id: req.profile.id,
        name,
        developer: developer || req.profile.full_name || "Indie",
        category: category || "Action",
        package_id,
        version,
        min_os: min_os || "Android 8+",
        description: description || "",
        apk_path,
        download_url: externalUrl,
        size_mb,
        sha256,
        scan_status: "clean"
      };

      if (shotUrls.length) payload.screenshots = shotUrls;

      const { data, error: dbErr } = await supabase
        .from("games")
        .upsert(payload, { onConflict: "slug" })
        .select()
        .single();

      if (dbErr) return res.status(500).json({ error: dbErr.message });
      res.status(201).json(data);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

app.post(
  "/api/games/:slug/shots",
  verifyOAuthUser,
  requireApprovedDeveloper,
  upload.array("shots", 8),
  async (req, res) => {
    try {
      const { slug } = req.params;
      const files = req.files || [];
      if (!files.length) {
        return res.status(400).json({ error: "No screenshots provided" });
      }

      const { data: game, error: gErr } = await supabase
        .from("games")
        .select("owner_id, screenshots")
        .eq("slug", slug)
        .single();

      if (gErr || !game) return res.status(404).json({ error: "Game not found" });
      if (game.owner_id && game.owner_id !== req.profile.id && req.profile.role !== "admin") {
        return res.status(403).json({ error: "Only the game owner can upload screenshots" });
      }

      const existing = Array.isArray(game.screenshots) ? game.screenshots : [];
      const added = await uploadShotsToBucket(slug, files);
      const screenshots = [...existing, ...added];

      const { data: updated, error: uErr } = await supabase
        .from("games")
        .update({ screenshots })
        .eq("slug", slug)
        .select()
        .single();

      if (uErr) return res.status(500).json({ error: uErr.message });
      res.json(updated);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

app.get("/api/games/:slug/download", async (req, res) => {
  try {
    const { slug } = req.params;
    const { data: game } = await supabase
      .from("games")
      .select("apk_path, download_url, downloads, scan_status")
      .eq("slug", slug)
      .single();

    if (!game || (!game.apk_path && !game.download_url)) {
      return res.status(404).send("APK not available");
    }

    await supabase
      .from("games")
      .update({ downloads: (game.downloads || 0) + 1 })
      .eq("slug", slug);

    if (game.apk_path) {
      const { data: pub } = supabase.storage
        .from("apks")
        .getPublicUrl(game.apk_path);
      return res.redirect(pub.publicUrl);
    }

    res.redirect(game.download_url);
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.post("/api/games/:slug/reviews", verifyOAuthUser, async (req, res) => {
  try {
    const { slug } = req.params;
    const { stars, comment } = req.body || {};

    const { data, error } = await supabase
      .from("reviews")
      .insert({
        game_slug: slug,
        user_id: req.profile.id,
        username: req.profile.full_name || req.profile.email || "Player",
        stars: Math.max(1, Math.min(5, Number(stars) || 5)),
        comment: String(comment || "").trim()
      })
      .select()
      .single();

    if (error) return res.status(500).json({ error: error.message });
    res.status(201).json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Running on port ${PORT}`));
