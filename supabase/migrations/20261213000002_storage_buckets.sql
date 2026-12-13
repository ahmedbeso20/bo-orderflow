-- Create Supabase Storage buckets for OrderFlow product images and encrypted backups
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES
  (
    'product-images',
    'product-images',
    true,
    6291456,
    ARRAY['image/png', 'image/jpeg', 'image/webp', 'image/gif']
  ),
  (
    'orderflow-backups',
    'orderflow-backups',
    false,
    524288000,
    NULL
  )
ON CONFLICT (id) DO UPDATE SET
  public = EXCLUDED.public,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;
