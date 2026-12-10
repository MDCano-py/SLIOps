const $ = (id) => document.getElementById(id);

async function call(path, method = "GET", body) {
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      "X-SLIOps-Request": "1",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.detail || "Request failed");
  return payload;
}

const status = await call("/api/external/status");
if (!status.enabled) {
  $("status").textContent =
    "External signing is not activated. Legal and Cyber must accept the signer boundary before invitations can be completed.";
} else {
  $("status").textContent =
    "Enter the invitation and one-time code from the approved message. This page does not show other documents.";
  $("verify").hidden = false;
}

$("verify").onsubmit = async (event) => {
  event.preventDefault();
  try {
    await call("/api/external/session", "POST", { token: $("token").value.trim(), otp: $("otp").value.trim() });
    const brief = await call("/api/external/brief");
    $("title").textContent = brief.title;
    $("who").textContent = brief.recipient_name + (brief.signed ? " · already signed" : " · signature required");
    const pdf = await fetch("/api/external/pdf", { credentials: "same-origin" });
    if (!pdf.ok) throw new Error("The document could not be opened");
    $("pdf").src = URL.createObjectURL(await pdf.blob());
    $("verify").hidden = true;
    $("review").hidden = false;
  } catch (error) {
    $("message").textContent = error.message;
  }
};

$("resend").onclick = async () => {
  try {
    await call("/api/external/otp", "POST", { token: $("token").value.trim() });
    $("message").textContent = "A new code was queued. It is not shown on this page.";
  } catch (error) {
    $("message").textContent = error.message;
  }
};

$("sign").onsubmit = async (event) => {
  event.preventDefault();
  try {
    const result = await call("/api/external/sign", "POST", { consent: true, method: "electronic" });
    $("message").textContent = result.duplicate ? "This signature was already recorded." : "Signature recorded.";
    $("sign").hidden = true;
  } catch (error) {
    $("message").textContent = error.message;
  }
};
