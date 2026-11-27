import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";
import { createTransport } from "./transport";

const root = document.getElementById("root");
if (!root) throw new Error('index.html has no element with id "root"');

const transport = createTransport();

createRoot(root).render(
  <StrictMode>
    <App transport={transport} />
  </StrictMode>,
);
