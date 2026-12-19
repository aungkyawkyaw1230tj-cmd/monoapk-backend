const express = require("express");
const cors = require("cors");
const multer = require("multer");
const crypto = require("crypto");
const { createClient } = require("@supabase/supabase-js");

const app = express();
app.use(cors());
app.use(express.json());

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 150 * 1024 * 1024 } // 150 MB max
});

const isZipApk = (buf) =>
  buf && buf.length > 4 &&
  buf[0] === 0x50 && buf[1] === 0x4b &&
  buf[2] === 0x03 && buf[3] === 0x04;

// List all games
app.get("/api/games", async (_req, res) => {
  const { data, error } = await supabase
    .from("games")
    .select("*")
    .eq("scan_status", "clean")
    .order("created_at", { ascending: false });

  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// Get single game + reviews
app.get("/api/games/:slug", async (req, res) => {
  const { slug } = req.params;
  const { data: game, error } = await supabase
    .from("games")
    .select("*")
    .eq("slug", slug)
    .single();

  if (error || !game) return res.status(404).json({ error: "Not found" });

  const { data: reviews } = await supabase
    .from("reviews")
    .select("*")
    .eq("game_slug", slug)
    .order("created_at", { ascending: false });

  res.json({ ...game, reviews: reviews || [] });
});

// Upload APK + metadata
app.post("/api/upload", upload.single("apk"), async (req, res) => {
  try {
    const { name, developer, category, package_id, version, min_os, description } = req.body;
    const file = req.file;
    if (!name || !package_id || !version || !file) {
      return res.status(400).json({ error: "Missing required fields or APK file" });
    }
    if (!isZipApk(file.buffer)) {
      return res.status(400).json({ error: "Invalid APK structure (not a valid ZIP/APK)" });
    }

    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const sha256 = crypto.createHash("sha256").update(file.buffer).digest("hex");
    const size_mb = Number((file.size / (1024 * 1024)).toFixed(2));
    const apk_path = `${slug}/${slug}-v${version}.apk`;

    const { error: upErr } = await supabase.storage
      .from("apks")
      .upload(apk_path, file.buffer, {
        contentType: "application/vnd.android.package-archive",
        upsert: true
      });
    if (upErr) return res.status(500).json({ error: upErr.message });

    const { data, error: dbErr } = await supabase
      .from("games")
      .upsert({
        slug, name, developer: developer || "Indie",
        category: category || "Action",
        package_id, version, min_os: min_os || "Android 8+",
        description: description || "",
        apk_path, size_mb, sha256, scan_status: "clean"
      }, { onConflict: "slug" })
      .select()
      .single();

    if (dbErr) return res.status(500).json({ error: dbErr.message });
    res.status(201).json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Direct download + increment counter
app.get("/api/games/:slug/download", async (req, res) => {
  const { slug } = req.params;
  const { data: game } = await supabase
    .from("games")
    .select("apk_path, downloads, scan_status")
    .eq("slug", slug)
    .single();

  if (!game || game.scan_status !== "clean" || !game.apk_path) {
    return res.status(404).send("APK not available");
  }

  await supabase
    .from("games")
    .update({ downloads: (game.downloads || 0) + 1 })
    .eq("slug", slug);

  const { data: pub } = supabase.storage.from("apks").getPublicUrl(game.apk_path);
  res.redirect(pub.publicUrl);
});

// Add review
app.post("/api/games/:slug/reviews", async (req, res) => {
  const { slug } = req.params;
  const { username, stars, comment } = req.body;
  const { data, error } = await supabase
    .from("reviews")
    .insert({ game_slug: slug, username: username || "Player", stars: Number(stars) || 5, comment: comment || "" })
    .select()
    .single();

  if (error) return res.status(500).json({ error: error.message });
  res.status(201).json(data);
});

app.get("/", (_req, res) => res.send("MonoAPK API is running"));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Running on port ${PORT}`));
