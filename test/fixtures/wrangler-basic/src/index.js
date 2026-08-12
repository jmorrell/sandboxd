export default {
  fetch() {
    return new Response("sandboxd-wrangler-preview\n", {
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  },
};
