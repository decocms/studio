# The nginx image serves ONLY the prebuilt SPA assets, so it needs neither the
# Bun runtime nor a dependency install. The release build stages apps/web/dist
# into apps/api/dist/client before packing the combined distribution. We then
# extract that dist/client straight out of the tarball (npm pack lays every file
# under package/). This also keeps the image independent of the Bun runtime and
# server-side dependencies.
FROM alpine:3.20 AS bundle

WORKDIR /src
COPY decocms.tgz /tmp/decocms.tgz
RUN tar -xzf /tmp/decocms.tgz -C /src
# npm pack gives every file of every release the same date, and nginx makes a
# file's ETag from its date and size. These keep their names from release to
# release, so the ETag has to tell them apart.
RUN find /src/package/dist/client/studio-modules -type f -exec touch {} +

FROM nginxinc/nginx-unprivileged:1.27-alpine

COPY --from=bundle /src/package/dist/client/ /usr/share/nginx/html/
COPY deploy/helm/studio/files/api-nginx.conf /etc/nginx/templates/default.conf.template
RUN rm -f /etc/nginx/conf.d/default.conf
ENV NGINX_ENVSUBST_FILTER=^STUDIO_NGINX_ \
    STUDIO_NGINX_API_MAX_CONNS=128

EXPOSE 8080
