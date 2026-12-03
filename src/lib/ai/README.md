# Use AI

This subsystem is a sibling of `src/lib/integrations`. An integration action
has fixed inputs and outputs; an AI model accepts a free-text prompt and
returns the fields requested by the user.

All inference goes through OpenRouter. To set up an account, provide an
OpenRouter inference API key in Settings → AI provider. AgentSDR verifies the
key and encrypts it before saving it. Select models from the OpenRouter
catalogue, choose a default, and save. Usage is billed to the connected
OpenRouter account.

Legacy settings may reference a specific upstream provider and retain their
existing provider pinning. Choosing models from the OpenRouter catalogue and
saving switches the workspace to OpenRouter-managed routing. AI columns saved
with the previous route need to be reselected after that switch.

After changing this subsystem, run `npx tsc --noEmit` and a production build.
