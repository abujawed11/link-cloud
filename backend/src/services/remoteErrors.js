// User-facing explanations for a video site refusing a download that was sent
// from AJBrowser (HLS stream or direct file). Those links usually carry a
// token that expires, or only work from the viewer's own IP address - say so,
// instead of a bare "Remote server responded 403".
const { httpError } = require('./ssrfGuard');

function explainRemoteError(err) {
  const status = err?.remoteStatus;
  if (status === 401 || status === 403) {
    return httpError(
      502,
      `The video site refused the download (HTTP ${status}). The link has probably expired, ` +
        'or the site only accepts your own IP address. Play the video again in AJBrowser and send it again.',
      { retryable: false }
    );
  }
  if (status === 404 || status === 410) {
    return httpError(
      502,
      `The video site says the file no longer exists (HTTP ${status}). The link has probably expired: ` +
        'play the video again in AJBrowser and send it again.',
      { retryable: false }
    );
  }
  return err;
}

module.exports = { explainRemoteError };
