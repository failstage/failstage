/** The sample shop fails the way real apps do: one service well, two badly. */
const byId = (id) => document.getElementById(id);
const switches = [...document.querySelectorAll("[data-service]")];

function update() {
	const down = new Set(switches.filter((s) => !s.checked).map((s) => s.dataset.service));
	const blank = down.has("picks");
	byId("page").hidden = blank;
	byId("waiting").hidden = !blank;
	byId("review").textContent = down.has("reviews")
		? "Reviews are unavailable right now."
		: "“Exactly as described, and it fits well.”";
	byId("review").classList.toggle("notice", down.has("reviews"));
	byId("buy").textContent = down.has("payments") ? "Please wait…" : "Buy now";
	byId("buy").disabled = down.has("payments");

	const outcome = byId("outcome");
	let state = "up";
	let text = "Everything is up. The page works.";
	if (blank) {
		state = "broken";
		text = "Broken. The whole page waits for a list of suggestions.";
	} else if (down.has("payments")) {
		state = "broken";
		text = "Broken. The button waits forever, and nobody is told why.";
	} else if (down.has("reviews")) {
		state = "copes";
		text = "Copes. Reviews are missing, but you can still buy.";
	}
	outcome.dataset.state = state;
	outcome.textContent = text;
}

for (const s of switches) {
	s.addEventListener("change", update);
}
// Browsers can restore switches after a reload.
update();
