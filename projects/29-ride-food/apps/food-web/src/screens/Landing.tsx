import { Link } from "react-router-dom";
import { ArrowRight, BadgeCheck, ChefHat, Clock3, ShieldCheck, ShoppingBag, Truck } from "lucide-react";
import { Button, Card, Logo } from "@mirvo/ui";
import { FoodArt } from "../components/FoodArt";
import { useStartEater } from "../components/RequireSession";

const STEPS = [
  { icon: ShoppingBag, title: "Pick a kitchen", body: "Twenty neighbourhood kitchens across two cities, with honest delivery fees and times." },
  { icon: ChefHat, title: "The kitchen accepts", body: "Your order reaches the kitchen only after the payment hold succeeds. They accept with a prep time." },
  { icon: Truck, title: "Track it to your door", body: "A courier is matched as the food gets ready, and you watch them on the map. The card is charged only on delivery." },
];

const PROMISES = [
  { icon: BadgeCheck, title: "Prices checked on our side", body: "If a price changes while you shop, you see the new total before you pay. Never a surprise charge." },
  { icon: ShieldCheck, title: "Tap twice, order once", body: "A slow network or a double tap cannot place the same order twice." },
  { icon: Clock3, title: "Holds, not charges", body: "Cancelled or declined orders release the hold. You pay for food that arrives." },
];

export function Landing() {
  const { start, pending, error } = useStartEater();
  return (
    <div className="min-h-dvh bg-white">
      <header className="mx-auto flex h-16 max-w-6xl items-center justify-between px-4 sm:px-6">
        <Logo product="Food" />
        <nav aria-label="For partners" className="flex items-center gap-1">
          <Link to="/courier/start" className="rounded-md px-2 py-1 text-label font-semibold text-accent-700 hover:underline">
            Deliver
          </Link>
          <Link to="/kitchen/start" className="rounded-md px-2 py-1 text-label font-semibold text-accent-700 hover:underline">
            For kitchens
          </Link>
        </nav>
      </header>

      <main>
        <section className="relative overflow-hidden">
          <div className="absolute inset-0 -z-10 bg-gradient-to-b from-accent-50 via-white to-white" aria-hidden="true" />
          <div className="mx-auto grid max-w-6xl items-center gap-10 px-4 pb-14 pt-8 sm:px-6 lg:grid-cols-2 lg:pb-20 lg:pt-14">
            <div className="animate-rise-in">
              <p className="inline-flex items-center gap-2 rounded-full bg-white px-3 py-1 text-caption font-semibold text-accent-800 shadow-e1">
                <span className="h-2 w-2 rounded-full bg-green-600" aria-hidden="true" /> Kitchens open in Harbourline and Kestrel Valley
              </p>
              <h1 className="mt-5 text-display text-ink sm:text-[3rem] sm:leading-[3.4rem]">
                Dinner from the neighbourhood, <span className="text-accent-700">at your door.</span>
              </h1>
              <p className="mt-4 max-w-xl text-body text-ink-muted sm:text-lg">
                Order from local kitchens, see the real total before you pay, and follow your food from the pan to your door.
              </p>
              <div className="mt-7 flex flex-col gap-3 sm:flex-row">
                <Button size="lg" loading={pending} onClick={() => void start()} trailing={<ArrowRight className="h-5 w-5" aria-hidden="true" />}>
                  Order as a guest
                </Button>
                <Link
                  to="/kitchen/start"
                  className="inline-flex h-12 items-center justify-center gap-2 rounded-lg border border-line-strong bg-white px-5 text-body font-semibold text-ink hover:bg-slate-50"
                >
                  <ChefHat className="h-5 w-5" aria-hidden="true" /> Run a kitchen
                </Link>
              </div>
              {error && (
                <p role="alert" className="mt-3 text-label text-red-700">
                  {error}
                </p>
              )}
              <p className="mt-4 text-caption text-ink-subtle">No sign-up. A guest session lasts two hours.</p>
            </div>

            <div className="relative mx-auto w-full max-w-md lg:max-w-none" aria-hidden="true">
              <div className="grid grid-cols-3 gap-3 sm:gap-4">
                {["dish:biryani:2", "dish:pizza:1", "dish:dosa:1", "dish:burger:1", "dish:curry:5", "dish:cake:1"].map((k, i) => (
                  <FoodArt key={k} imageKey={k} rounded="rounded-2xl" className={i % 2 ? "translate-y-5 shadow-e2" : "shadow-e2"} />
                ))}
              </div>
              <Card className="absolute -bottom-4 left-4 right-4 flex items-center gap-3 p-3 sm:left-10 sm:right-auto sm:w-72">
                <span className="flex h-10 w-10 items-center justify-center rounded-full bg-accent-600 text-white">
                  <Truck className="h-5 w-5" />
                </span>
                <div>
                  <p className="text-label text-ink">On the way to you</p>
                  <p className="text-caption text-ink-muted">Saffron Handi, 2 items</p>
                </div>
              </Card>
            </div>
          </div>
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
          <Card className="flex flex-col items-start gap-4 bg-accent-700 p-6 text-white sm:flex-row sm:items-center sm:justify-between sm:p-8">
            <div>
              <h2 className="text-title">Run a kitchen for an hour</h2>
              <p className="mt-1 text-body text-white">Open the kitchen console in another tab, then order as a guest and accept your own order.</p>
            </div>
            <Link to="/kitchen/start" className="inline-flex h-12 items-center gap-2 rounded-lg bg-white px-5 text-body font-semibold text-accent-800 hover:bg-accent-50">
              Open the kitchen console <ArrowRight className="h-5 w-5" aria-hidden="true" />
            </Link>
          </Card>
        </section>
      </main>

      <footer className="border-t border-line">
        <div className="mx-auto flex max-w-6xl flex-col gap-2 px-4 py-6 text-caption text-ink-muted sm:flex-row sm:justify-between sm:px-6">
          <p>Mirvo Food is a demo. Restaurants, dishes, people, places and payments are synthetic; no real card is ever charged.</p>
          <p>Part of the Mirvo platform.</p>
        </div>
      </footer>
    </div>
  );
}
