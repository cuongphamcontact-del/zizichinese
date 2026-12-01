-- Chạy SAU schema: cấp quyền cho các bảng/hàm đã tạo (giống Supabase)
grant all on all tables in schema public to anon, authenticated, service_role;
grant all on all sequences in schema public to anon, authenticated, service_role;
grant execute on all functions in schema public to anon, authenticated, service_role;
notify pgrst, 'reload schema';
