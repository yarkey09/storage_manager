-- vision_clip 的接入示意表；正式产品可并入主库，asset_id 指向 assets.id。
-- 向量单独存，换模型不改变媒体身份。

CREATE TABLE IF NOT EXISTS media_items (
  id          TEXT PRIMARY KEY,
  type        TEXT NOT NULL CHECK (type IN ('image', 'video')),
  path        TEXT NOT NULL,
  duration_s  REAL,
  width       INTEGER,
  height      INTEGER,
  frame_count INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS media_frames (
  media_id     TEXT NOT NULL,
  model_id     TEXT NOT NULL,
  frame_index  INTEGER NOT NULL,
  timestamp_s  REAL NOT NULL DEFAULT 0,
  frame_path   TEXT,
  dim          INTEGER NOT NULL,
  vector       BLOB NOT NULL,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (media_id, model_id, frame_index)
);

CREATE INDEX IF NOT EXISTS idx_media_frames_model
  ON media_frames(model_id);

CREATE TABLE IF NOT EXISTS media_tags (
  media_id  TEXT NOT NULL,
  model_id  TEXT NOT NULL,
  tag       TEXT NOT NULL,
  score     REAL NOT NULL,
  category  TEXT,
  PRIMARY KEY (media_id, model_id, tag)
);
