-- Shows set by hand (link-cloud-windows PLAN.md, "Series"). The apps group
-- episodes into shows from their names ("Mirzapur.S01E03..."); these columns
-- override that for files whose names don't say it.
--   series_name    NULL = automatic (read from the name), '' = not part of any
--                  show, text = in this show.
--   series_season  NULL = from the name (only used with a series_name).
--   series_episode NULL = from the name (only used with a series_name).
ALTER TABLE files
  ADD COLUMN series_name    VARCHAR(200) NULL AFTER display_name,
  ADD COLUMN series_season  SMALLINT UNSIGNED NULL AFTER series_name,
  ADD COLUMN series_episode SMALLINT UNSIGNED NULL AFTER series_season;
