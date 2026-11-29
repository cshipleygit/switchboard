# An n8n image with the Switchboard Citation Check node, for local testing.
# Build `dist/` first (npm run build). Match the tag to the n8n you run, and pin its digest.
FROM n8nio/n8n:2.49.8
# Outside /home/node/.n8n, so the data volume doesn't hide it.
ENV N8N_CUSTOM_EXTENSIONS=/opt/n8n-custom
# Lets the node load n8n-workflow from the n8n install in the image.
ENV NODE_PATH=/usr/local/lib/node_modules/n8n/node_modules
COPY --chown=node:node package.json /opt/n8n-custom/n8n-nodes-switchboard/package.json
COPY --chown=node:node dist/ /opt/n8n-custom/n8n-nodes-switchboard/dist/
USER node
