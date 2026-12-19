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
  limits: { fileSize: 150 * 1024 * 1024 }
});

const isZipApk = (buf) =>
  buf && buf.length > 4 &&
  buf[0] === 0x50 && buf[1] === 0x4b &&
  buf[2] === 0x03 && buf[3] === 0x04;

app.get("/api/games", async (_req, res) => {
  const { data, error } = await supabase
    .from("games")
    .select("*")
    .eq("scan_status", "clean")
    .order("created_at", { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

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

app.post(
  "/api/upload",
  upload.fields([
    { name: "apk", maxCount: 1 },
    { name: "shots", maxCount: 8 }
  ]),
  async (req, res) => {
    try {
      const { name, developer, category, package_id, version, min_os, description } = req.body;
      const apkFile = req.files?.apk?.[0];
      const shotFiles = req.files?.shots || [];

      if (!name || !package_id || !version || !apkFile) {
        return res.status(400).json({ error: "Missing required fields or APK file" });
      }
      if (!isZipApk(apkFile.buffer)) {
        return res.status(400).json({ error: "Invalid APK structure (not a valid ZIP/APK)" });
      }

      const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      const sha256 = crypto.createHash("sha256").update(apkFile.buffer).digest("hex");
      const size_mb = Number((apkFile.size / (1024 * 1024)).toFixed(2));
      const apk_path = `${slug}/${slug}-v${version}.apk`;

      const { error: upErr } = await supabase.storage
        .from("apks")
        .upload(apk_path, apkFile.buffer, {
          contentType: "application/vnd.android.package-archive",
          upsert: true
        });
      if (upErr) return res.status(500).json({ error: `APK upload failed: ${upErr.message}` });

      const shotUrls = [];
      for (let i = 0; i < shotFiles.length; i++) {
        const sf = shotFiles[i];
        const ext = (sf.originalname.split(".").pop() || "png").toLowerCase();
        const shotPath = `${slug}/shot-${Date.now()}-${i}.${ext}`;
        const { error: sErr } = await supabase.storage
          .from("shots")
          .upload(shotPath, sf.buffer, {
            contentType: sf.mimetype || "image/png",
            upsert: true
          });
        if (!sErr) {
          const { data: pub } = supabase.storage.from("shots").getPublicUrl(shotPath);
          if (pub?.publicUrl) shotUrls.push(pub.publicUrl);
        }
      }

      const payload = {
        slug,
        name,
        developer: developer || "Indie",
        category: category || "Action",
        package_id,
        version,
        min_os: min_os || "Android 8+",
        description: description || "",
        apk_path,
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

app.post("/api/games/:slug/shots", upload.array("shots", 8), async (req, res) => {
  try {
    const { slug } = req.params;
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ error: "No screenshots provided" });

    const { data: game, error: gErr } = await supabase
      .from("games")
      .select("screenshots")
      .eq("slug", slug)
      .single();
    if (gErr || !game) return res.status(404).json({ error: "Game not found" });

    const existing = Array.isArray(game.screenshots) ? game.screenshots : [];
    const added = [];
    for (let i = 0; i < files.length; i++) {
      const sf = files[i];
      const ext = (sf.originalname.split(".").pop() || "png").toLowerCase();
      const shotPath = `${slug}/shot-${Date.now()}-${i}.${ext}`;
      const { error: sErr } = await supabase.storage
        .from("shots")
        .upload(shotPath, sf.buffer, {
          contentType: sf.mimetype || "image/png",
          upsert: true
        });
      if (!sErr) {
        const { data: pub } = supabase.storage.from("shots").getPublicUrl(shotPath);
        if (pub?.publicUrl) added.push(pub.publicUrl);
      }
    }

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
});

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

app.post("/api/games/:slug/reviews", async (req, res) => {
  const { slug } = req.params;
  const { username, stars, comment } = req.body;
  const { data, error } = await supabase
    .from("reviews")
    .insert({
      game_slug: slug,
      username: username || "Player",
      stars: Number(stars) || 5,
      comment: comment || ""
    })
    .select()
    .single();
  if (error) return res.status(500).json({ error: error.message });
  res.status(201).json(data);
});

app.get("/", (_req, res) => res.send("MonoAPK API is running"));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Running on port ${PORT}`));
