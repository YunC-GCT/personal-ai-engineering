FROM node:24.18.0-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git ripgrep fd-find \
    && ln -s /usr/bin/fdfind /usr/local/bin/fd \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g --no-audit --no-fund @earendil-works/pi-coding-agent@1.12.0 \
    && npm cache clean --force \
    && mkdir -p /state /workspace/snapshot /skills \
    && chown -R node:node /state /workspace /skills \
    && touch /state/.paes-volume-owner \
    && chown node:node /state/.paes-volume-owner
ENV HOME=/home/node PI_CODING_AGENT_DIR=/state
USER node
WORKDIR /workspace/snapshot
ENTRYPOINT ["pi"]
CMD ["--version"]
