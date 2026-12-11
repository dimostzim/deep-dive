// Validation, strict XML SVG sanitization, and HTML/record generation for user-added custom panels ("kind": "user").

import {
  CARD_WIDTHS,
  MAX_USER_CARD_IMAGE_BYTES,
  USER_CARD_IMAGE_MIME_TYPES,
  type CardWidth,
  type CreateUserCardRequest,
  type UserCardImageMimeType,
} from "../shared/api.ts";
import type { CardRecord } from "../shared/card-record.ts";
import { CARD_STYLE } from "./figure-style.ts";

/** Maximum HTTP JSON body size for POST /api/boards/:boardId/cards (fits a 20 MiB base64 image + text). */
export const MAX_USER_CARD_BODY_BYTES = 28 * 1024 * 1024;

const MAX_TITLE_LENGTH = 500;
const MAX_NOTE_LENGTH = 100_000;
const MAX_IMAGE_NAME_LENGTH = 200;
const MAX_SVG_NESTING_DEPTH = 256;
const ILLEGAL_XML_CONTROL_CHAR = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const XLINK_NAMESPACE = "http://www.w3.org/1999/xlink";
const XML_NAMESPACE = "http://www.w3.org/XML/1998/namespace";

const FORBIDDEN_SVG_TAGS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "object",
  "embed",
  "applet",
  "base",
  "meta",
  "link",
  "audio",
  "video",
  "set",
]);
const ANIMATION_SVG_TAGS = new Set(["animate", "animatemotion", "animatetransform"]);
const URL_ATTRS = new Set(["src", "href", "xlink:href", "action", "formaction", "poster", "data", "srcset", "background"]);
const PRESENTATION_URL_ATTRS = new Set([
  "fill",
  "stroke",
  "clip-path",
  "mask",
  "filter",
  "marker-start",
  "marker-mid",
  "marker-end",
]);
const SAFE_FRAGMENT_REF = /^#[^\s"'()<>\\]+$/;
const IMAGE_SET_PATTERN = /(?:^|[^a-z0-9_-])(?:-[a-z]+-)?image-set\s*\(/i;
const EMBEDDED_RASTER_DATA_URI = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/i;
const UNSAFE_SCHEME_PATTERN = /(?:javascript|vbscript|data|http|https|file):|\/\//i;
const XML_NAME_START = /[A-Za-z_]/;
const XML_NAME_CHAR = /[A-Za-z0-9._:-]/;

interface XmlAttribute {
  name: string;
  value: string;
}

interface XmlElement {
  name: string;
  attrs: XmlAttribute[];
  children: XmlElement[];
  textContent: string;
  tagStartOffset: number;
  tagEndOffset: number;
}

interface TextSpan {
  start: number;
  end: number;
}

export class InvalidUserCardRequest extends Error {}

export interface PreparedUserCard {
  slug: string;
  width: CardWidth;
  html: string;
  record: Extract<CardRecord, { kind: "user" }>;
}

/** Validates a custom panel request and builds its self-contained HTML and card record. */
export function prepareUserCard(request: CreateUserCardRequest, date = new Date()): PreparedUserCard {
  const title = request.title.trim();
  if (title === "") throw new InvalidUserCardRequest("A panel needs a title.");
  if (title.length > MAX_TITLE_LENGTH) throw new InvalidUserCardRequest(`The panel title must be at most ${MAX_TITLE_LENGTH} characters.`);

  const normalizedNote = request.note === undefined ? undefined : request.note.replace(/\r\n?/g, "\n").trim();
  const note = normalizedNote === undefined || normalizedNote === "" ? undefined : normalizedNote;
  if (note !== undefined && note.length > MAX_NOTE_LENGTH) {
    throw new InvalidUserCardRequest(`The panel note must be at most ${MAX_NOTE_LENGTH} characters.`);
  }

  let validatedImage: { name: string; mimeType: UserCardImageMimeType; base64: string } | undefined;
  if (request.image !== undefined) {
    validatedImage = validateUserCardImage(request.image.name, request.image.mimeType, request.image.dataBase64);
  }

  if (note === undefined && validatedImage === undefined) {
    throw new InvalidUserCardRequest("A panel needs a note, an image, or both.");
  }

  if (request.width !== undefined && !CARD_WIDTHS.includes(request.width)) {
    throw new InvalidUserCardRequest("Card width must be 1, 2, 3, or 4.");
  }
  const width: CardWidth = request.width ?? (validatedImage !== undefined ? 2 : 1);

  const html = buildUserCardHtml(title, note, width, validatedImage);
  const record: Extract<CardRecord, { kind: "user" }> = {
    kind: "user",
    agentProgram: "User",
    model: "",
    date: formatLocalDate(date),
    followUpQuestion: "",
    ...(note === undefined ? {} : { note }),
    ...(validatedImage === undefined ? {} : { imageName: validatedImage.name }),
  };

  return { slug: makeUserCardSlug(title), width, html, record };
}

function validateUserCardImage(
  rawName: string,
  rawMimeType: string,
  rawBase64: string,
): { name: string; mimeType: UserCardImageMimeType; base64: string } {
  const name = rawName.trim();
  if (
    name === "" ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(name)
  ) {
    throw new InvalidUserCardRequest("The uploaded image needs a valid file name without path separators or control characters.");
  }
  if (name.length > MAX_IMAGE_NAME_LENGTH) {
    throw new InvalidUserCardRequest("The uploaded image file name is too long.");
  }

  const mimeType = rawMimeType.trim().toLowerCase();
  if (!USER_CARD_IMAGE_MIME_TYPES.includes(mimeType as UserCardImageMimeType)) {
    throw new InvalidUserCardRequest(`Unsupported image type "${rawMimeType}". Use PNG, JPEG, WebP, or SVG.`);
  }
  const validMime = mimeType as UserCardImageMimeType;

  const { cleanedBase64, bytes } = decodeAndCheckBase64(rawBase64, MAX_USER_CARD_IMAGE_BYTES);

  if (validMime === "image/svg+xml") {
    const safeSvg = validateAndNormalizeSvg(bytes);
    return { name, mimeType: validMime, base64: Buffer.from(safeSvg, "utf8").toString("base64") };
  }

  if (!matchesRasterMagicBytes(bytes, validMime)) {
    throw new InvalidUserCardRequest(`The uploaded file does not match its declared image type (${validMime}).`);
  }
  return { name, mimeType: validMime, base64: cleanedBase64 };
}

function decodeAndCheckBase64(rawBase64: string, maxBytes: number): { cleanedBase64: string; bytes: Buffer } {
  const cleanedBase64 = rawBase64.replace(/\s+/g, "");
  if (cleanedBase64 === "" || cleanedBase64.length % 4 !== 0 || !BASE64_PATTERN.test(cleanedBase64)) {
    throw new InvalidUserCardRequest("The uploaded image data is not valid base64.");
  }
  const padding = cleanedBase64.endsWith("==") ? 2 : cleanedBase64.endsWith("=") ? 1 : 0;
  const decodedLength = (cleanedBase64.length / 4) * 3 - padding;
  if (decodedLength <= 0) {
    throw new InvalidUserCardRequest("The uploaded image is empty.");
  }
  if (decodedLength > maxBytes) {
    throw new InvalidUserCardRequest("The uploaded image exceeds the 20 MiB size limit.");
  }
  const bytes = Buffer.from(cleanedBase64, "base64");
  if (bytes.length > maxBytes) {
    throw new InvalidUserCardRequest("The uploaded image exceeds the 20 MiB size limit.");
  }
  return { cleanedBase64, bytes };
}

export function matchesRasterMagicBytes(bytes: Buffer, mimeType: Exclude<UserCardImageMimeType, "image/svg+xml">): boolean {
  if (mimeType === "image/png") {
    return (
      bytes.length >= 8 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    );
  }
  if (mimeType === "image/jpeg") {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  return (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  );
}

/**
 * Strictly parses an SVG as well-formed UTF-8 XML, rejects illegal XML 1.0 C0 control characters
 * and non-UTF-8 XML declarations, strips the XML declaration, non-rendering DOCTYPE (without internal
 * subset), and <metadata> blocks (as emitted by Matplotlib savefig), rejects XML entities, CDATA,
 * processing instructions other than <?xml ?>, unclosed/mismatched tags, prefixed elements,
 * non-standard prefixed attributes, scripts, event handlers, foreignObject, CSS escapes,
 * image-set(), and external URLs, and ensures the root <svg> carries xmlns for <img> rendering.
 */
export function validateAndNormalizeSvg(bytes: Buffer): string {
  if (bytes.includes(0)) {
    throw new InvalidUserCardRequest("The SVG is not valid UTF-8 text.");
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new InvalidUserCardRequest("The SVG is not valid UTF-8 text.");
  }
  if (ILLEGAL_XML_CONTROL_CHAR.test(text)) {
    throw new InvalidUserCardRequest("The SVG contains disallowed control characters.");
  }
  text = text.replace(/^\uFEFF/, "").trim();
  if (text === "") {
    throw new InvalidUserCardRequest("The SVG is empty.");
  }

  const parsed = parseStrictSvgXml(text);
  const stripSpans: TextSpan[] = [];
  if (parsed.xmlDeclSpan !== undefined) stripSpans.push(parsed.xmlDeclSpan);
  if (parsed.doctypeSpan !== undefined) stripSpans.push(parsed.doctypeSpan);
  collectMetadataSpans(parsed.root, stripSpans);
  validateSvgElement(parsed.root, false);

  if (stripSpans.length > 0) {
    stripSpans.sort((a, b) => b.start - a.start);
    for (const span of stripSpans) {
      text = text.slice(0, span.start) + text.slice(span.end);
    }
    text = text.trim();
  }

  const hasXmlns = parsed.root.attrs.some((attr) => attr.name === "xmlns");
  if (!hasXmlns) {
    const reparsed = parseStrictSvgXml(text);
    const insertAt = reparsed.root.tagStartOffset + "<svg".length;
    text = text.slice(0, insertAt) + ` xmlns="${SVG_NAMESPACE}"` + text.slice(insertAt);
  }
  return text;
}

function collectMetadataSpans(root: XmlElement, spans: TextSpan[]): void {
  const stack: XmlElement[] = [root];
  while (stack.length > 0) {
    const element = stack.pop()!;
    for (let index = element.children.length - 1; index >= 0; index--) {
      const child = element.children[index]!;
      if (child.name === "metadata") {
        spans.push({ start: child.tagStartOffset, end: child.tagEndOffset });
      } else {
        stack.push(child);
      }
    }
  }
}

/** Strict iterative XML parser for SVGs: enforces UTF-8-only well-formedness and rejects internal-subset DOCTYPE/CDATA/PIs. */
function parseStrictSvgXml(source: string): { root: XmlElement; xmlDeclSpan?: TextSpan; doctypeSpan?: TextSpan } {
  let pos = 0;
  const len = source.length;

  const skipWhitespace = () => {
    while (pos < len && (source[pos] === " " || source[pos] === "\t" || source[pos] === "\n" || source[pos] === "\r")) {
      pos++;
    }
  };

  const parseComment = () => {
    pos += 4; // skip "<!--"
    const end = source.indexOf("-->", pos);
    if (end === -1) throw new InvalidUserCardRequest("The SVG has an unclosed XML comment.");
    if (source.slice(pos, end).includes("--")) {
      throw new InvalidUserCardRequest("The SVG has a malformed XML comment.");
    }
    pos = end + 3;
  };

  const parseXmlDeclaration = (): TextSpan => {
    const start = pos;
    const end = source.indexOf("?>", pos + 5);
    if (end === -1) throw new InvalidUserCardRequest("The SVG has an unclosed XML declaration.");
    const body = source.slice(pos + 5, end).trim();
    const match =
      /^version\s*=\s*(?:"1\.[01]"|'1\.[01]')(?:\s+encoding\s*=\s*(?:"([^"]+)"|'([^']+)'))?(?:\s+standalone\s*=\s*(?:"(?:yes|no)"|'(?:yes|no)'))?$/i.exec(
        body,
      );
    if (match === null) {
      throw new InvalidUserCardRequest("The SVG has a malformed XML declaration.");
    }
    const declaredEncoding = match[1] ?? match[2];
    if (declaredEncoding !== undefined && declaredEncoding.toLowerCase() !== "utf-8") {
      throw new InvalidUserCardRequest(`The SVG declares unsupported encoding "${declaredEncoding}"; only UTF-8 is allowed.`);
    }
    pos = end + 2;
    return { start, end: pos };
  };

  const parseSvgDoctype = (): TextSpan => {
    const start = pos;
    const end = source.indexOf(">", pos);
    if (end === -1) throw new InvalidUserCardRequest("The SVG has an unclosed DOCTYPE declaration.");
    const declaration = source.slice(start, end + 1);
    if (declaration.includes("[")) {
      throw new InvalidUserCardRequest("The SVG contains a disallowed DOCTYPE internal subset.");
    }
    if (
      !/^<!DOCTYPE\s+svg(?:\s+PUBLIC\s+(?:"[^"]*"|'[^']*')\s+(?:"[^"]*"|'[^']*')|\s+SYSTEM\s+(?:"[^"]*"|'[^']*'))?\s*>$/.test(
        declaration,
      )
    ) {
      throw new InvalidUserCardRequest("The SVG contains a disallowed or malformed DOCTYPE declaration.");
    }
    pos = end + 1;
    return { start, end: pos };
  };

  const readName = (): string => {
    if (pos >= len || !XML_NAME_START.test(source[pos]!)) {
      throw new InvalidUserCardRequest("The SVG is not well-formed XML.");
    }
    const start = pos;
    pos++;
    while (pos < len && XML_NAME_CHAR.test(source[pos]!)) pos++;
    return source.slice(start, pos);
  };

  const readOpenTag = (): { element: XmlElement; selfClosing: boolean } => {
    const tagStartOffset = pos;
    pos++; // skip "<"
    const name = readName();
    const attrs: XmlAttribute[] = [];
    const seenAttrs = new Set<string>();

    while (pos < len) {
      const beforeWs = pos;
      skipWhitespace();
      if (pos >= len) throw new InvalidUserCardRequest(`The SVG has an unclosed <${name}> tag.`);
      if (source[pos] === ">") {
        pos++;
        return {
          element: { name, attrs, children: [], textContent: "", tagStartOffset, tagEndOffset: pos },
          selfClosing: false,
        };
      }
      if (source.startsWith("/>", pos)) {
        pos += 2;
        return {
          element: { name, attrs, children: [], textContent: "", tagStartOffset, tagEndOffset: pos },
          selfClosing: true,
        };
      }
      if (pos === beforeWs) {
        throw new InvalidUserCardRequest(`The SVG is missing whitespace before an attribute in <${name}>.`);
      }
      const attrName = readName();
      if (seenAttrs.has(attrName)) {
        throw new InvalidUserCardRequest(`The SVG has duplicate attribute "${attrName}" on <${name}>.`);
      }
      seenAttrs.add(attrName);
      skipWhitespace();
      if (source[pos] !== "=") {
        throw new InvalidUserCardRequest(`The SVG has a malformed attribute "${attrName}" on <${name}>.`);
      }
      pos++;
      skipWhitespace();
      const quote = source[pos];
      if (quote !== '"' && quote !== "'") {
        throw new InvalidUserCardRequest(`The SVG has an unquoted attribute "${attrName}" on <${name}>.`);
      }
      pos++;
      const valueStart = pos;
      while (pos < len && source[pos] !== quote) {
        if (source[pos] === "<") {
          throw new InvalidUserCardRequest(`The SVG has an invalid "<" inside attribute "${attrName}".`);
        }
        pos++;
      }
      if (pos >= len) {
        throw new InvalidUserCardRequest(`The SVG has an unterminated attribute "${attrName}".`);
      }
      const rawValue = source.slice(valueStart, pos);
      pos++; // skip closing quote
      attrs.push({ name: attrName, value: decodeXmlEntities(rawValue) });
    }

    throw new InvalidUserCardRequest(`The SVG has an unclosed <${name}> tag.`);
  };

  const parseRootElement = (): XmlElement => {
    const first = readOpenTag();
    if (first.selfClosing) return first.element;
    const stack: XmlElement[] = [first.element];

    while (stack.length > 0) {
      const current = stack[stack.length - 1]!;
      if (pos >= len) {
        throw new InvalidUserCardRequest(`The SVG is missing a closing </${current.name}> tag.`);
      }
      if (source.startsWith("</", pos)) {
        pos += 2;
        const closeName = readName();
        skipWhitespace();
        if (source[pos] !== ">") {
          throw new InvalidUserCardRequest(`The SVG has an unclosed </${closeName}> end tag.`);
        }
        pos++;
        if (closeName !== current.name) {
          throw new InvalidUserCardRequest(`The SVG has mismatched tags: <${current.name}> closed by </${closeName}>.`);
        }
        current.tagEndOffset = pos;
        stack.pop();
        continue;
      }
      if (source.startsWith("<!--", pos)) {
        parseComment();
        continue;
      }
      if (source.startsWith("<!", pos) || source.startsWith("<?", pos)) {
        throw new InvalidUserCardRequest("The SVG contains disallowed XML directives, DOCTYPE, or CDATA.");
      }
      if (source[pos] === "<") {
        if (stack.length > MAX_SVG_NESTING_DEPTH) {
          throw new InvalidUserCardRequest("The SVG exceeds the maximum nesting depth.");
        }
        const child = readOpenTag();
        current.children.push(child.element);
        if (!child.selfClosing) {
          stack.push(child.element);
        }
        continue;
      }
      const nextTag = source.indexOf("<", pos);
      if (nextTag === -1) {
        throw new InvalidUserCardRequest(`The SVG is missing a closing </${current.name}> tag.`);
      }
      const rawText = source.slice(pos, nextTag);
      if (rawText.includes("]]>")) {
        throw new InvalidUserCardRequest("The SVG contains disallowed ']]>' in character data.");
      }
      current.textContent += decodeXmlEntities(rawText);
      pos = nextTag;
    }

    return first.element;
  };

  let xmlDeclSpan: TextSpan | undefined;
  if (source.startsWith("<?xml", pos) && pos + 5 < len && /\s/.test(source[pos + 5]!)) {
    xmlDeclSpan = parseXmlDeclaration();
  }
  let doctypeSpan: TextSpan | undefined;
  while (pos < len) {
    skipWhitespace();
    if (source.startsWith("<!--", pos)) {
      parseComment();
      continue;
    }
    if (doctypeSpan === undefined && source.startsWith("<!DOCTYPE", pos)) {
      doctypeSpan = parseSvgDoctype();
      continue;
    }
    break;
  }
  if (pos >= len || source[pos] !== "<" || source.startsWith("<!", pos) || source.startsWith("<?", pos) || source.startsWith("</", pos)) {
    throw new InvalidUserCardRequest("The SVG must be well-formed XML with a single <svg> root element (no DOCTYPE subsets, entities, or CDATA).");
  }

  const root = parseRootElement();
  if (root.name !== "svg") {
    throw new InvalidUserCardRequest("The SVG must have a single <svg> root element.");
  }

  while (pos < len) {
    skipWhitespace();
    if (pos >= len) break;
    if (source.startsWith("<!--", pos)) {
      parseComment();
      continue;
    }
    throw new InvalidUserCardRequest("The SVG has unexpected trailing content after </svg>.");
  }

  return {
    root,
    ...(xmlDeclSpan === undefined ? {} : { xmlDeclSpan }),
    ...(doctypeSpan === undefined ? {} : { doctypeSpan }),
  };
}

function decodeXmlEntities(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw.replace(/&([^;\s&]*);?|&/g, (match, body: string | undefined) => {
    if (!match.endsWith(";") || body === undefined || body === "") {
      throw new InvalidUserCardRequest("The SVG contains a malformed XML entity reference.");
    }
    if (body === "amp") return "&";
    if (body === "lt") return "<";
    if (body === "gt") return ">";
    if (body === "quot") return '"';
    if (body === "apos") return "'";
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const hex = body.slice(2);
      if (!/^[0-9a-fA-F]+$/.test(hex)) {
        throw new InvalidUserCardRequest("The SVG contains an invalid hexadecimal XML character reference.");
      }
      return decodeXmlCodePoint(Number.parseInt(hex, 16));
    }
    if (body.startsWith("#")) {
      const dec = body.slice(1);
      if (!/^[0-9]+$/.test(dec)) {
        throw new InvalidUserCardRequest("The SVG contains an invalid numeric XML character reference.");
      }
      return decodeXmlCodePoint(Number.parseInt(dec, 10));
    }
    throw new InvalidUserCardRequest(`The SVG contains disallowed XML entity "&${body};".`);
  });
}

function decodeXmlCodePoint(cp: number): string {
  const valid =
    cp === 0x09 ||
    cp === 0x0a ||
    cp === 0x0d ||
    (cp >= 0x20 && cp <= 0xd7ff && cp !== 0x7f) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff);
  if (!valid) {
    throw new InvalidUserCardRequest("The SVG contains an invalid XML character code point.");
  }
  return String.fromCodePoint(cp);
}

function validateSvgElement(root: XmlElement, initialXlink: boolean): void {
  const stack: { element: XmlElement; inheritedXlink: boolean }[] = [{ element: root, inheritedXlink: initialXlink }];
  while (stack.length > 0) {
    const { element, inheritedXlink } = stack.pop()!;
    if (element.name === "metadata") {
      // Non-rendering <metadata> blocks (such as Matplotlib's RDF metadata) are stripped from the stored SVG.
      continue;
    }
    if (element.name.includes(":")) {
      throw new InvalidUserCardRequest(`The SVG contains disallowed prefixed element "<${element.name}>".`);
    }
    const tag = element.name.toLowerCase();
    if (FORBIDDEN_SVG_TAGS.has(tag)) {
      throw new InvalidUserCardRequest(`The SVG contains disallowed <${tag}>.`);
    }

    let xlinkInScope = inheritedXlink;
    for (const attr of element.attrs) {
      if (attr.name === "xmlns") {
        if (attr.value.trim() !== SVG_NAMESPACE) {
          throw new InvalidUserCardRequest(`The SVG binds xmlns to disallowed namespace "${attr.value}".`);
        }
      } else if (attr.name.startsWith("xmlns:")) {
        if (attr.name === "xmlns:xlink" && attr.value.trim() === XLINK_NAMESPACE) {
          xlinkInScope = true;
        } else if (attr.name === "xmlns:xml" && attr.value.trim() === XML_NAMESPACE) {
          // Standard XML namespace binding.
        } else {
          throw new InvalidUserCardRequest(`The SVG contains disallowed namespace binding "${attr.name}".`);
        }
      }
    }

    if (tag === "style") {
      checkSafeSvgCss(element.textContent);
    }

    for (const attr of element.attrs) {
      const rawName = attr.name;
      const loweredName = rawName.toLowerCase();
      const value = attr.value.trim();

      if (rawName === "xmlns" || rawName.startsWith("xmlns:")) continue;

      if (rawName.includes(":")) {
        if (rawName === "xlink:href") {
          if (!xlinkInScope) {
            throw new InvalidUserCardRequest('The SVG uses "xlink:href" without binding xmlns:xlink.');
          }
        } else if (rawName !== "xml:space" && rawName !== "xml:lang") {
          throw new InvalidUserCardRequest(`The SVG contains disallowed prefixed attribute "${rawName}".`);
        }
      }

      if (loweredName.startsWith("on")) {
        throw new InvalidUserCardRequest(`The SVG contains disallowed event handler "${rawName}".`);
      }

      if (loweredName === "style") {
        checkSafeSvgCss(attr.value);
      } else {
        if (IMAGE_SET_PATTERN.test(value)) {
          throw new InvalidUserCardRequest(`The SVG contains disallowed image-set() in "${rawName}".`);
        }
        if (/\burl\s*\(/i.test(value)) {
          if (!PRESENTATION_URL_ATTRS.has(loweredName)) {
            throw new InvalidUserCardRequest(`The SVG contains disallowed url() in "${rawName}".`);
          }
          if (value.includes("\\")) {
            throw new InvalidUserCardRequest(`The SVG contains disallowed backslash in "${rawName}".`);
          }
          checkSafeSvgCssUrls(value);
        }
      }

      if (URL_ATTRS.has(loweredName)) {
        if (tag === "image" && (loweredName === "href" || rawName === "xlink:href")) {
          if (!SAFE_FRAGMENT_REF.test(value)) {
            validateEmbeddedRasterDataUri(value);
          }
        } else if (!SAFE_FRAGMENT_REF.test(value)) {
          throw new InvalidUserCardRequest(`The SVG contains disallowed URL in "${rawName}".`);
        }
      }

      if (ANIMATION_SVG_TAGS.has(tag)) {
        if (loweredName === "attributename") {
          const targetAttr = value.toLowerCase();
          if (targetAttr.includes(":") || URL_ATTRS.has(targetAttr) || targetAttr === "style" || targetAttr.startsWith("on")) {
            throw new InvalidUserCardRequest(`The SVG animates disallowed attribute "${value}".`);
          }
        }
        if (
          (loweredName === "values" || loweredName === "from" || loweredName === "to" || loweredName === "by") &&
          (value.includes("\\") || UNSAFE_SCHEME_PATTERN.test(value) || /\burl\s*\(/i.test(value) || IMAGE_SET_PATTERN.test(value))
        ) {
          throw new InvalidUserCardRequest("The SVG contains a disallowed animation value.");
        }
      }
    }

    for (let index = element.children.length - 1; index >= 0; index--) {
      stack.push({ element: element.children[index]!, inheritedXlink: xlinkInScope });
    }
  }
}

/** Validates an embedded raster data URI on <image href/xlink:href> (e.g. Matplotlib imshow SVGs). */
function validateEmbeddedRasterDataUri(value: string): void {
  const match = EMBEDDED_RASTER_DATA_URI.exec(value);
  if (match === null) {
    throw new InvalidUserCardRequest("The SVG <image> only allows local references or base64 PNG, JPEG, or WebP data URIs.");
  }
  const mimeType = match[1]!.toLowerCase() as Exclude<UserCardImageMimeType, "image/svg+xml">;
  const { bytes } = decodeAndCheckBase64(match[2]!, MAX_USER_CARD_IMAGE_BYTES);
  if (!matchesRasterMagicBytes(bytes, mimeType)) {
    throw new InvalidUserCardRequest(`The embedded <image> inside the SVG does not match its declared type (${mimeType}).`);
  }
}

export interface StripCssCommentsResult {
  stripped: string;
  unterminatedString: boolean;
  unclosedComment: boolean;
}

/**
 * Strips CSS block comments while respecting single- and double-quoted strings (including escaped
 * quotes inside strings), so a quoted "/*" never swallows subsequent rules, declarations, or URLs.
 */
export function stripCssComments(css: string): StripCssCommentsResult {
  let cursor = 0;
  let stripped = "";
  while (cursor < css.length) {
    const ch = css[cursor]!;
    if (ch === '"' || ch === "'") {
      const start = cursor;
      cursor++;
      let closed = false;
      while (cursor < css.length) {
        const inner = css[cursor]!;
        if (inner === "\\" && cursor + 1 < css.length) {
          cursor += 2;
          continue;
        }
        if (inner === ch) {
          cursor++;
          closed = true;
          break;
        }
        cursor++;
      }
      if (!closed) {
        return { stripped: stripped + css.slice(start), unterminatedString: true, unclosedComment: false };
      }
      stripped += css.slice(start, cursor);
      continue;
    }
    if (ch === "/" && css[cursor + 1] === "*") {
      const end = css.indexOf("*/", cursor + 2);
      if (end === -1) {
        return { stripped, unterminatedString: false, unclosedComment: true };
      }
      stripped += " ";
      cursor = end + 2;
      continue;
    }
    stripped += ch;
    cursor++;
  }
  return { stripped, unterminatedString: false, unclosedComment: false };
}

function checkSafeSvgCss(css: string): void {
  if (css.includes("\\")) {
    throw new InvalidUserCardRequest("The SVG contains disallowed CSS escape sequences.");
  }
  const { stripped, unterminatedString, unclosedComment } = stripCssComments(css);
  if (unterminatedString) {
    throw new InvalidUserCardRequest("The SVG contains an unterminated CSS string.");
  }
  if (unclosedComment) {
    throw new InvalidUserCardRequest("The SVG contains an unclosed CSS comment.");
  }
  if (/@import\b/i.test(stripped)) {
    throw new InvalidUserCardRequest("The SVG contains disallowed CSS @import.");
  }
  if (IMAGE_SET_PATTERN.test(stripped)) {
    throw new InvalidUserCardRequest("The SVG contains disallowed CSS image-set().");
  }
  if (/\bexpression\s*\(/i.test(stripped) || /\bbehavior\s*:/i.test(stripped)) {
    throw new InvalidUserCardRequest("The SVG contains disallowed CSS expressions.");
  }
  checkSafeSvgCssUrls(stripped);
}

function checkSafeSvgCssUrls(text: string): void {
  const urlCall = /\burl\s*\(/gi;
  for (const match of text.matchAll(urlCall)) {
    const rest = text.slice(match.index + match[0].length);
    const closed = /^\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)/.exec(rest);
    const target = (closed?.[1] ?? closed?.[2] ?? closed?.[3])?.trim();
    if (target === undefined || !SAFE_FRAGMENT_REF.test(target)) {
      throw new InvalidUserCardRequest("The SVG contains an external or disallowed CSS url().");
    }
  }
}

/** Extra layout rules appended for user-created custom panels beyond CARD_STYLE. */
export const USER_CARD_EXTRA_STYLE = `
h1:first-child { margin-top: 0; }
h1, p { overflow-wrap: anywhere; }
p + p { margin-top: 10px; }
`;

function buildUserCardHtml(
  title: string,
  note: string | undefined,
  width: CardWidth,
  image: { name: string; mimeType: UserCardImageMimeType; base64: string } | undefined,
): string {
  const escapedTitle = escapeHtml(title);
  const figureHtml =
    image === undefined
      ? ""
      : `<div class="figure"><img src="data:${image.mimeType};base64,${image.base64}" alt="${escapedTitle}"></div>\n`;
  const noteHtml =
    note === undefined
      ? ""
      : note
          .split(/\n{2,}/)
          .map((paragraph) => `<p>${escapeHtml(paragraph).replaceAll("\n", "<br>")}</p>\n`)
          .join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="card-width" content="${width}">
<style>${CARD_STYLE}</style>
<style>${USER_CARD_EXTRA_STYLE}</style>
</head>
<body>
${figureHtml}<h1>${escapedTitle}</h1>
${noteHtml}</body>
</html>
`;
}

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function makeUserCardSlug(title: string): string {
  const slug = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return slug || "panel";
}

export function formatLocalDate(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
}
