// Links with a sign-in token, in the forms in which a link can reach the output of Antigravity, for the
// stand-in program and its tests. The marker is not a real token.

export const TOKEN_MARKER = "STAND-IN-MARK";

export const LINK_FORMS = [
  `https://accounts.google.com/v3/signin/continue?plt=${TOKEN_MARKER}&continue=https://antigravity.google&flowName=GlifWebSignIn`,
  `HTTPS://accounts.google.com/x?plt=${TOKEN_MARKER}`,
  `https://a.example/it's/x?plt=${TOKEN_MARKER}`,
  `https://a.example/x?hint='me'&plt=${TOKEN_MARKER}`,
  // As a command prints a JSON text that holds the link: one more escape once it is inside a JSON line.
  String.raw`https:\/\/a.example\/x?continue=y\u0026plt=${TOKEN_MARKER}`,
  // `?` and `#` written as JSON escapes, both single-escaped in a JSON line and double-escaped inside a JSON text.
  String.raw`https://a.example/x\u003fplt=${TOKEN_MARKER}`,
  String.raw`https://a.example/x\u0023plt=${TOKEN_MARKER}`,
];
