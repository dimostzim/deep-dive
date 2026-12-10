// Crisp inline offline SVG brand marks for agent program providers in the model picker.

export function ProviderLogo({ name, size = 15 }: { name: string; size?: number }) {
  const normalized = name.trim().toLowerCase();
  if (normalized.includes("claude")) {
    // Anthropic / Claude starburst emblem
    return (
      <svg
        className="provider-logo provider-logo--claude"
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
      >
        <path
          d="M12 2.5v5.2m0 8.6v5.2M2.5 12h5.2m8.6 0h5.2M5.28 5.28l3.68 3.68m6.08 6.08 3.68 3.68m0-13.44-3.68 3.68m-6.08 6.08-3.68 3.68"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (normalized.includes("codex") || normalized.includes("openai")) {
    // OpenAI / Codex geometric hex-knot emblem
    return (
      <svg
        className="provider-logo provider-logo--codex"
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
      >
        <path
          d="M12 3.2 19.6 7.6v8.8L12 20.8 4.4 16.4V7.6L12 3.2Z"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinejoin="round"
        />
        <path
          d="M12 3.2v6.1m7.6-1.7-5.3 3.1m5.3 5.7-5.3-3.1M12 20.8v-6.1m-7.6 1.7 5.3-3.1M4.4 7.6l5.3 3.1"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
        <circle cx="12" cy="12" r="2.2" fill="currentColor" />
      </svg>
    );
  }
  if (normalized.includes("antigravity") || normalized.includes("gemini")) {
    // Antigravity / Gemini four-point sparkle emblem
    return (
      <svg
        className="provider-logo provider-logo--antigravity"
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
      >
        <path
          d="M12 2.4c1.2 5.1 4.5 8.4 9.6 9.6-5.1 1.2-8.4 4.5-9.6 9.6-1.2-5.1-4.5-8.4-9.6-9.6 5.1-1.2 8.4-4.5 9.6-9.6Z"
          fill="currentColor"
        />
      </svg>
    );
  }
  // Neutral fallback emblem for test or custom agent programs
  return (
    <svg
      className="provider-logo provider-logo--default"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <rect x="4" y="4" width="16" height="16" rx="4.5" stroke="currentColor" strokeWidth="1.9" />
      <circle cx="12" cy="12" r="2.6" fill="currentColor" />
    </svg>
  );
}
