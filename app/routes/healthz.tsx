// Health check for Render and the keep-alive ping. Touches no database so it
// never wakes Neon on its own.
export const loader = () => new Response("ok", { headers: { "Cache-Control": "no-store" } });
