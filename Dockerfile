FROM node:26-alpine

RUN apk add --no-cache tini chromium

# Chromium upgrades http:// navigations to https:// on its own, and upstream
# returns that internal 307 as the page's status, so every http URL renders as
# a redirect. The --disable-features=HttpsUpgrades flag stopped working when the
# feature became a policy; only the policy turns it off now.
RUN mkdir -p /etc/chromium/policies/managed \
 && echo '{"HttpsUpgradesEnabled": false, "HttpsOnlyMode": "disallowed"}' > /etc/chromium/policies/managed/https.json

WORKDIR "/app"
# Dependencies first: editing server.js must not invalidate the install layer
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js url-normalize.js ./

EXPOSE 3000

LABEL org.opencontainers.image.description="Containerization of the Prerender Service"

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server.js"]
