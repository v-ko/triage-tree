import React from "react";
import ReactDOM from "react-dom/client";
import "./App.css";
import { AppViewState } from "./AppViewState";
import { triage } from "./facade";
import { App } from "./App";

const appViewState = new AppViewState();
triage.setAppViewState(appViewState, { persistUi: true });

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App state={appViewState} />
  </React.StrictMode>
);

triage.initialize().catch((err) => {
  console.error("Failed to connect to Triage Tree server:", err);
});

