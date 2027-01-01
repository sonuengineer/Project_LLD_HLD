// Sign-in form: posts to /auth/login; the agent sets an HttpOnly session cookie and says where to go next.
const form = document.getElementById("login");
const user = document.getElementById("username");
const pass = document.getElementById("password");
const remember = document.getElementById("remember");
const error = document.getElementById("error");
const submit = document.getElementById("submit");
const toggle = document.getElementById("toggle");

const saved = localStorage.getItem("ops-user");
if (saved) {
  user.value = saved;
  pass.focus();
} else {
  user.focus();
}

toggle.addEventListener("click", () => {
  const show = pass.type === "password";
  pass.type = show ? "text" : "password";
  toggle.setAttribute("aria-pressed", String(show));
  toggle.setAttribute("aria-label", show ? "Hide password" : "Show password");
  pass.focus();
});

function showError(text) {
  error.textContent = text;
  error.hidden = false;
  form.classList.remove("shake");
  void form.offsetWidth; // restart the animation
  form.classList.add("shake");
}

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  error.hidden = true;
  if (!user.value.trim() || !pass.value) {
    showError("Enter your username and password.");
    return;
  }
  submit.disabled = true;
  submit.classList.add("busy");
  try {
    const res = await fetch("/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Ops-Request": "1" },
      body: JSON.stringify({
        username: user.value.trim(),
        password: pass.value,
        remember: remember.checked,
        next: new URLSearchParams(location.search).get("next") || "/",
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok) {
      localStorage.setItem("ops-user", user.value.trim());
      submit.classList.add("done");
      location.replace(data.next || "/");
      return;
    }
    showError(data.message || `Sign-in failed (${res.status}).`);
    pass.select();
  } catch {
    showError("Could not reach the server. Check your connection.");
  }
  submit.disabled = false;
  submit.classList.remove("busy");
});
