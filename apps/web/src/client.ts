const profileName = document.querySelector("#profile-name");
const liveStatus = document.querySelector("#live-status");

if (profileName && liveStatus) {
  const events = new EventSource("/profile/live");

  events.addEventListener("profile", (event) => {
    const { status, name } = JSON.parse(event.data);
    if (typeof name === "string") profileName.textContent = name;
    if (status === "error") {
      liveStatus.textContent = "Live updates unavailable. Reload to retry.";
      events.close();
    } else {
      liveStatus.textContent =
        status === "live" ? "Live updates connected" : "Connecting to live updates…";
    }
  });
  events.addEventListener("error", () => {
    liveStatus.textContent =
      events.readyState === EventSource.CLOSED
        ? "Live updates ended. Reload to reconnect."
        : "Reconnecting to live updates…";
  });
}
