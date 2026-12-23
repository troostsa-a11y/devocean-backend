/**
 * Auto-replies repeat visitor-supplied text in authenticated lodge mail, so they
 * must never be sent to the lodge's own mailboxes, where booking automation
 * reads incoming mail. Parsing as a URL host applies the same case, trailing-dot
 * and Unicode normalization a mail service may apply to the domain.
 */
const LODGE_DOMAIN = 'devoceanlodge.com';

export function isLodgeRecipient(email) {
  try {
    const domain = email.slice(email.lastIndexOf('@') + 1);
    const host = new URL(`http://${domain}`).hostname.replace(/\.+$/, '');
    return host === LODGE_DOMAIN || host.endsWith(`.${LODGE_DOMAIN}`);
  } catch {
    return true; // Not a usable mail domain.
  }
}
