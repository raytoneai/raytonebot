# RaytoneBot

- Keep this single-user assistant's scope and model choices tied to the user's request.
- Extend the UI surface that already owns a feature. For a missing agent state, investigate event translation before adding another surface.
- Preserve unrelated user work. Deployment targets and irreversible data changes are user decisions; existing authorization still applies.
- Keep real credentials out of source, artifacts and agent-visible inputs; arbitrary secrets cannot all be recognized mechanically.
- Report what the evidence proves and what remains unverified. Local, fixture and deployed behavior are different claims.
