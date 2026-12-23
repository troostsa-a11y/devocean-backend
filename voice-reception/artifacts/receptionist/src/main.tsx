import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";
import { removeLegacyToken } from "./lib/auth";

removeLegacyToken();

createRoot(document.getElementById("root")!).render(<App />);
