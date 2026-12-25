import { Link } from "react-router-dom";
import { ArrowRight, BadgeCheck, Car, Gauge, MapPinned, Navigation, ShieldCheck, Timer } from "lucide-react";
import { Button, Card, Logo } from "@mirvo/ui";
import { useStartRider } from "../components/RequireSession";
import { DriverPortrait, VehicleArt } from "../components/VehicleArt";
import type { RideProduct } from "@mirvo/core";

const FLEET: { product: RideProduct; name: string; line: string }[] = [
  { product: "go", name: "Go", line: "Everyday hatchbacks at the lowest fare" },
  { product: "comfort", name: "Comfort", line: "Roomier sedans with more legroom" },
  { product: "xl", name: "XL", line: "Six seats for groups and luggage" },
];

const STEPS = [
  { icon: MapPinned, title: "Set your pickup and drop", body: "Search a street or a landmark, or tap the map. You see three car types with their prices straight away." },
  { icon: Car, title: "A nearby driver accepts", body: "Your ride is offered to the nearest free drivers one at a time, so only one of them ever gets it." },
  { icon: Navigation, title: "Watch them come to you", body: "Follow the car on the live map, ride, and pay for the distance driven. Never more than the hold." },
];

const PROMISES = [
  { icon: BadgeCheck, title: "The price you saw is the price you asked for", body: "Every price is signed and held for two minutes. An old price is never booked by accident." },
  { icon: ShieldCheck, title: "Tap twice, ride once", body: "A slow network or a double tap cannot book two cars or charge you twice." },
  { icon: Gauge, title: "Busy-time pricing, in the open", body: "When demand runs ahead of cars, prices rise in small steps with a firm cap, and you see it before you book." },
];

/** A small drawn city for the hero: streets, a river and a car on its route (no map tiles, no photos). */
function HeroMap() {
  return (
    <svg viewBox="0 0 400 300" className="h-full w-full" role="img" aria-label="Illustration of a car on its way to a pickup">
      <rect width="400" height="300" fill="#f1f5f9" />
      <path d="M0 210 C 90 190, 160 250, 260 220 S 380 180, 400 190 L 400 240 C 360 235, 300 270, 240 262 S 80 240, 0 255 Z" fill="#c7dcf5" />
      {[40, 110, 180, 250, 320].map((x) => (
        <line key={x} x1={x} y1="0" x2={x + 20} y2="300" stroke="#fff" strokeWidth="7" />
      ))}
      {[40, 100, 160].map((y) => (
        <line key={y} x1="0" y1={y} x2="400" y2={y + 12} stroke="#fff" strokeWidth="7" />
      ))}
      <path d="M60 52 L 130 64 L 197 106 L 268 120 L 330 170" fill="none" stroke="rgb(var(--accent-600))" strokeWidth="6" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="60" cy="52" r="9" fill="#16a34a" stroke="#fff" strokeWidth="3" />
      <circle cx="330" cy="170" r="9" fill="rgb(var(--accent-700))" stroke="#fff" strokeWidth="3" />
      <g transform="translate(197 106)">
        <circle r="15" fill="rgb(var(--accent-600))" stroke="#fff" strokeWidth="3" />
        <path d="M-6 3 L -4 -3 L 4 -3 L 6 3 Z" fill="#fff" />
      </g>
    </svg>
  );
}

export function Landing() {
  const { start, pending, error } = useStartRider();
  return (
    <div className="min-h-dvh bg-white">
      <header className="mx-auto flex h-16 max-w-6xl items-center justify-between px-4 sm:px-6">
        <Logo product="Ride" />
        <nav aria-label="For drivers" className="flex items-center gap-1">
          <Link to="/drive/start" className="rounded-md px-2 py-1 text-label font-semibold text-accent-700 hover:underline">
            Drive
          </Link>
        </nav>
      </header>

      <main>
        <section className="relative overflow-hidden">
          <div className="absolute inset-0 -z-10 bg-gradient-to-b from-accent-50 via-white to-white" aria-hidden="true" />
          <div className="mx-auto grid max-w-6xl items-center gap-10 px-4 pb-14 pt-8 sm:px-6 lg:grid-cols-2 lg:pb-20 lg:pt-14">
            <div className="animate-rise-in">
              <p className="inline-flex items-center gap-2 rounded-full bg-white px-3 py-1 text-caption font-semibold text-accent-800 shadow-e1">
                <span className="h-2 w-2 rounded-full bg-green-600" aria-hidden="true" /> Cars on the road in Harbourline and Kestrel Valley
              </p>
              <h1 className="mt-5 text-display text-ink sm:text-[3rem] sm:leading-[3.4rem]">
                Across town, <span className="text-accent-700">at a price you saw first.</span>
              </h1>
              <p className="mt-4 max-w-xl text-body text-ink-muted sm:text-lg">
                Pick a pickup and a drop-off, see the fare for each car, and watch your driver come to you on the live map.
              </p>
              <div className="mt-7 flex flex-col gap-3 sm:flex-row">
                <Button size="lg" loading={pending} onClick={() => void start()} trailing={<ArrowRight className="h-5 w-5" aria-hidden="true" />}>
                  Ride as a guest
                </Button>
                <Link
                  to="/drive/start"
                  className="inline-flex h-12 items-center justify-center gap-2 rounded-lg border border-line-strong bg-white px-5 text-body font-semibold text-ink hover:bg-slate-50"
                >
                  <Car className="h-5 w-5" aria-hidden="true" /> Drive with Mirvo
                </Link>
              </div>
              {error && (
                <p role="alert" className="mt-3 text-label text-red-700">
                  {error}
                </p>
              )}
              <p className="mt-4 text-caption text-ink-subtle">No sign-up. A guest session lasts two hours.</p>
            </div>

            <div className="relative mx-auto w-full max-w-md lg:max-w-none">
              <div className="aspect-[4/3] overflow-hidden rounded-3xl shadow-e3 ring-1 ring-line">
                <HeroMap />
              </div>
              <Card className="absolute -bottom-6 left-4 right-4 flex items-center gap-3 rounded-2xl p-3 shadow-e3 sm:left-8 sm:right-auto sm:w-[22rem]" aria-hidden="true">
                <DriverPortrait name="Ravi Kumar" className="h-12 w-12 shrink-0" />
                <div className="min-w-0 flex-1">
                  <p className="text-label font-bold text-ink">Arriving in 4 min</p>
                  <p className="truncate text-caption text-ink-muted">Teal hatchback, HL 21 K 4410</p>
                </div>
                <VehicleArt product="go" className="h-10 w-20 shrink-0" />
              </Card>
              <span className="absolute right-4 top-4 inline-flex items-center gap-1.5 rounded-full bg-ink px-3 py-1.5 text-caption font-bold text-white shadow-e2" aria-hidden="true">
                <Timer className="h-3.5 w-3.5 text-green-400" /> Price held for 2:00
              </span>
            </div>
          </div>
        </section>

        <section aria-labelledby="fleet" className="mx-auto max-w-6xl px-4 pt-14 sm:px-6">
          <h2 id="fleet" className="text-title text-ink">
            Three ways to ride
          </h2>
          <ul className="mt-6 grid gap-4 sm:grid-cols-3">
            {FLEET.map((f) => (
              <li key={f.product} className="flex items-center gap-4 rounded-2xl bg-gradient-to-br from-accent-50 to-white p-4 ring-1 ring-line sm:flex-col sm:items-start sm:p-5">
                <VehicleArt product={f.product} className="h-14 w-28 shrink-0 sm:h-20 sm:w-40" />
                <div>
                  <h3 className="text-heading font-bold text-ink">{f.name}</h3>
                  <p className="text-body text-ink-muted">{f.line}</p>
                </div>
              </li>
            ))}
          </ul>
        </section>

        <section aria-labelledby="how" className="mx-auto max-w-6xl px-4 py-14 sm:px-6">
          <h2 id="how" className="text-title text-ink">
            How it works
          </h2>
          <ol className="mt-6 grid gap-4 sm:grid-cols-3">
            {STEPS.map((s, i) => (
              <li key={s.title}>
                <Card className="h-full p-5">
                  <span className="flex h-10 w-10 items-center justify-center rounded-full bg-accent-50 text-accent-700">
                    <s.icon className="h-5 w-5" aria-hidden="true" />
                  </span>
                  <p className="mt-4 text-caption font-semibold text-accent-700">Step {i + 1}</p>
                  <h3 className="mt-1 text-heading text-ink">{s.title}</h3>
                  <p className="mt-1 text-body text-ink-muted">{s.body}</p>
                </Card>
              </li>
            ))}
          </ol>
        </section>

        <section aria-labelledby="promises" className="bg-surface-sunken">
          <div className="mx-auto max-w-6xl px-4 py-14 sm:px-6">
            <h2 id="promises" className="text-title text-ink">
              Built to be fair
            </h2>
            <div className="mt-6 grid gap-6 sm:grid-cols-3">
              {PROMISES.map((p) => (
                <div key={p.title} className="flex gap-3">
                  <p.icon className="mt-0.5 h-5 w-5 shrink-0 text-accent-700" aria-hidden="true" />
                  <div>
                    <h3 className="text-label font-semibold text-ink">{p.title}</h3>
                    <p className="mt-1 text-body text-ink-muted">{p.body}</p>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </section>

        <section className="mx-auto max-w-6xl px-4 py-14 sm:px-6">
          <div className="flex flex-col items-start gap-4 rounded-2xl bg-gradient-to-br from-accent-600 to-accent-900 p-6 text-white shadow-e2 sm:flex-row sm:items-center sm:justify-between sm:p-8">
            <div>
              <h2 className="text-title">Be the driver too</h2>
              <p className="mt-1 text-body text-white">Open the driver app in another tab, go online, then book a ride here and accept your own offer.</p>
            </div>
            <Link to="/drive/start" className="inline-flex h-12 items-center gap-2 rounded-lg bg-white px-5 text-body font-semibold text-accent-800 hover:bg-accent-50">
              Open the driver app <ArrowRight className="h-5 w-5" aria-hidden="true" />
            </Link>
          </div>
        </section>
      </main>

      <footer className="border-t border-line">
        <div className="mx-auto flex max-w-6xl flex-col gap-2 px-4 py-6 text-caption text-ink-muted sm:flex-row sm:justify-between sm:px-6">
          <p>Mirvo Ride is a demo. Cities, streets, drivers, cars and payments are synthetic; no real card is ever charged.</p>
          <p>Part of the Mirvo platform.</p>
        </div>
      </footer>
    </div>
  );
}
