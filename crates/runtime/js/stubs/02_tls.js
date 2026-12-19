// Stub for "ext:deno_net/02_tls.js". deno_fetch only needs it for
// Deno.createHttpClient() with client certificates, which oxact does not
// expose. ASCII only: deno_core rejects extension code with non-ASCII text.
(function () {
  function loadTlsKeyPair() {
    throw new TypeError("custom TLS clients are not supported by oxact");
  }
  return { loadTlsKeyPair };
})();
