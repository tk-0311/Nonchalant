import { connection } from "next/server";
import App from "../client/App";

export default async function Page() {
  // The dashboard's framework scripts receive a fresh CSP nonce per request.
  await connection();
  return <App />;
}
