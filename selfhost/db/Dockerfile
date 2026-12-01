FROM postgres:16-alpine
# Lớp tương thích + schema gốc của dự án (theo đúng thứ tự đã chạy trên Supabase) + cấp quyền
COPY selfhost/db/init/00-compat.sql /docker-entrypoint-initdb.d/00-compat.sql
COPY supabase/schema.sql                              /docker-entrypoint-initdb.d/10-schema.sql
COPY supabase/update-2026-10-16-tai-lieu-5000-tu.sql  /docker-entrypoint-initdb.d/11-update.sql
COPY supabase/update-2026-10-23-phan-quyen.sql        /docker-entrypoint-initdb.d/12-update.sql
COPY supabase/update-2026-10-27-capi.sql              /docker-entrypoint-initdb.d/13-update.sql
COPY supabase/update-2026-10-28-form.sql              /docker-entrypoint-initdb.d/14-update.sql
COPY supabase/update-2026-11-20-tieng-trung-kcn.sql   /docker-entrypoint-initdb.d/15-update.sql
COPY selfhost/db/init/90-grants.sql /docker-entrypoint-initdb.d/90-grants.sql
COPY selfhost/db/init/05-set-authenticator.sh /docker-entrypoint-initdb.d/05-set-authenticator.sh
