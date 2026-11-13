# The agent's container. It holds nothing of the game: the engine and the tower live in
# the Inspect process on the host and reach the agent only as bridged MCP tools.
FROM debian:bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates git \
 && rm -rf /var/lib/apt/lists/*
RUN useradd -m -s /bin/bash player
USER player
WORKDIR /home/player
CMD ["tail", "-f", "/dev/null"]
