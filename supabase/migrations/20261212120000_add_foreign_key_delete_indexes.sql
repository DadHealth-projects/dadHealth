-- DB-01 / BUG-20: Add missing leading foreign-key indexes.
-- Restrict changes to application tables in public.

BEGIN;

CREATE INDEX IF NOT EXISTS posts_user_id_idx
ON public.posts (user_id);

CREATE INDEX IF NOT EXISTS journal_entries_user_id_idx
ON public.journal_entries (user_id);

CREATE INDEX IF NOT EXISTS milestones_user_id_idx
ON public.milestones (user_id);

CREATE INDEX IF NOT EXISTS comments_user_id_idx
ON public.comments (user_id);

CREATE INDEX IF NOT EXISTS comments_parent_id_idx
ON public.comments (parent_id);

CREATE INDEX IF NOT EXISTS likes_post_id_idx
ON public.likes (post_id);

CREATE INDEX IF NOT EXISTS saved_posts_post_id_idx
ON public.saved_posts (post_id);

CREATE INDEX IF NOT EXISTS dad_dates_user_id_idx
ON public.dad_dates (user_id);

CREATE INDEX IF NOT EXISTS anonymous_post_owners_user_id_idx
ON public.anonymous_post_owners (user_id);

CREATE INDEX IF NOT EXISTS user_circles_circle_id_idx
ON public.user_circles (circle_id);

CREATE INDEX IF NOT EXISTS user_profile_client_id_idx
ON public.user_profile (client_id);

CREATE INDEX IF NOT EXISTS user_profile_co_parent_id_idx
ON public.user_profile (co_parent_id);

COMMIT;
