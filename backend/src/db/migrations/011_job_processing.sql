-- 'processing': a stream (HLS) job has downloaded every piece and is now
-- joining them and letting FFmpeg build the final .mp4. That can take a while
-- on a big stream, and without its own status the job looked hung at ~99%.
ALTER TABLE jobs
  MODIFY COLUMN status ENUM('queued','downloading','processing','paused','done','failed','cancelled') NOT NULL DEFAULT 'queued';
