# LenJS roadmap

The current implementation and evidence are tracked in [PARITY.md](PARITY.md). The minimal routing API, runtime models, docs, SQL relationships, middleware, authentication, protocols, services, admin and development CLI are implemented.

Remaining work for a full parity release:

1. Run the authored PostgreSQL, MySQL and MongoDB integration suite and resolve backend-specific failures.
2. Extend data-preserving history repair from SQLite to PostgreSQL/MySQL. Confirmed project resets and empty-project history clearing are implemented.
3. Complete visual browser acceptance for the admin console and broader WebSocket room/heartbeat/load testing.
4. Exercise live social providers using registered development applications, and configurable OpenAI/Ollama test endpoints.
5. Establish a public package/release policy, versioned compatibility guarantees and upgrade documentation before publishing.

A broad feature implementation is not equivalent to completing these release acceptance checks.
