if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").then((reg) => {
    reg.addEventListener("updatefound", () => {
      const worker = reg.installing;
      if (!worker) return;
      worker.addEventListener("statechange", () => {
        if (worker.state === "activated" && navigator.serviceWorker.controller) {
          const banner = document.getElementById("sw-update");
          if (banner) banner.hidden = false;
        }
      });
    });
  });
}

document.getElementById("sw-update-refresh")?.addEventListener("click", () => {
  location.reload();
});
