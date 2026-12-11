import { createRoot } from "react-dom/client";
import { Collections } from "./collections";
import { CredentialProfiles } from "./credential-profiles";
import { HttpPolicies } from "./http-policies";
import { TlsSettings } from "./tls-settings";
import "./connection.css";

const mount = document.getElementById("connection-root");
if (mount) {
  const path = window.location.pathname;
  createRoot(mount).render(path === "/tls" ? <TlsSettings /> : path === "/http-policies" ? <HttpPolicies /> :
    path === "/collections" ? <Collections /> : <CredentialProfiles />);
}