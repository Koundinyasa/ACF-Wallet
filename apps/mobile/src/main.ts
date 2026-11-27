/**
 * PIKS mobile entry. Order matters: phone patches first, then the shared wallet screens
 * (apps/extension/entrypoints/popup/main.ts, built with the mobile host modules; see
 * tooling/extension-host.ts), then the mobile design so it overrides the shared theme.
 */
import { hideBootWhenReady } from "./boot";
import "./native";
import "@acf/extension-ui";
import "./mobile.css";

hideBootWhenReady();
