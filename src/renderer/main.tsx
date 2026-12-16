import "@fontsource-variable/inter";
import { createRoot } from "react-dom/client";
import type { Theme } from "../shared/api.ts";
import { App } from "./App.tsx";
import "./styles.css";
import "./v2/v2.css";

// A file dropped outside a drop zone would otherwise replace the app with the file.
for (const eventName of ["dragover", "drop"]) {
  window.addEventListener(eventName, (event) => event.preventDefault());
}

// macOS uses an inset titlebar that needs left padding for traffic lights; Linux and browsers use normal padding.
if (window.deepDive?.platform === "darwin") document.documentElement.dataset.platform = "darwin";

// The server writes the chosen theme into the page, so the first paint is already in that theme.
const initialTheme = document.documentElement.dataset.theme as Theme;
createRoot(document.getElementById("root")!).render(<App initialTheme={initialTheme} />);
