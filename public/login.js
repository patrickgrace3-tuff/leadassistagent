// Sign-in page. Plain JS, no build step.
const $ = (id) => document.getElementById(id);

// Only go back to a page on this site.
function nextPath() {
  const next = new URLSearchParams(location.search).get("next") || "/";
  return next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/\\") ? next : "/";
}

function showError(message) {
  $("error").textContent = message;
  $("error").hidden = !message;
}

async function init() {
  const state = await fetch("/auth/state").then((r) => r.json()).catch(() => null);
  if (!state) return;
  if (state.signedIn || (!state.authEnabled && state.local)) {
    location.replace(nextPath());
    return;
  }
  if (!state.authEnabled) {
    $("notice").hidden = false;
    $("notice").textContent =
      "No users are set up yet. On a server (such as Render), set ADMIN_EMAIL and ADMIN_PASSWORD in its environment settings and restart; then sign in with them here.";
    $("login").hidden = true;
  }
}

$("login").addEventListener("submit", async (event) => {
  event.preventDefault();
  showError("");
  const email = $("email").value.trim();
  const password = $("password").value;
  if (!email || !password) return showError("Enter your email and password.");
  const button = $("submit");
  button.disabled = true;
  button.textContent = "Signing in…";
  try {
    const response = await fetch("/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Sign-in failed (${response.status}).`);
    location.replace(nextPath());
  } catch (err) {
    showError(err.message);
    $("password").select();
  } finally {
    button.disabled = false;
    button.textContent = "Sign in";
  }
});

init();
