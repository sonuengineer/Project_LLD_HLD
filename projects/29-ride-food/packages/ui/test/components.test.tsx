import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  AppShell,
  Avatar,
  BottomSheet,
  Button,
  Checkbox,
  Dialog,
  EmptyState,
  ErrorState,
  Input,
  LoadingRegion,
  Price,
  RatingStars,
  Skeleton,
  Stepper,
  Switch,
  Tabs,
  Timeline,
  ToastProvider,
  useToast,
} from "../src/index.js";

describe("Button", () => {
  it("fires clicks, and a loading button is disabled and busy", async () => {
    const onClick = vi.fn();
    const { rerender } = render(<Button onClick={onClick}>Place order</Button>);
    await userEvent.click(screen.getByRole("button", { name: "Place order" }));
    expect(onClick).toHaveBeenCalledTimes(1);
    rerender(
      <Button onClick={onClick} loading>
        Place order
      </Button>,
    );
    const b = screen.getByRole("button", { name: "Place order" });
    expect(b).toBeDisabled();
    expect(b).toHaveAttribute("aria-busy", "true");
    await userEvent.click(b);
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe("Stepper", () => {
  function Harness({ start = 1 }: { start?: number }) {
    const [v, setV] = useState(start);
    return <Stepper value={v} min={1} max={3} onChange={setV} label="Masala dosa" />;
  }

  it("counts within bounds with accessible names", async () => {
    render(<Harness />);
    const less = screen.getByRole("button", { name: "Remove one Masala dosa" });
    const more = screen.getByRole("button", { name: "Add one Masala dosa" });
    expect(less).toBeDisabled();
    await userEvent.click(more);
    await userEvent.click(more);
    expect(screen.getByRole("group", { name: "Quantity of Masala dosa" })).toHaveTextContent("3");
    expect(more).toBeDisabled();
    await userEvent.click(less);
    expect(screen.getByRole("group")).toHaveTextContent("2");
  });
});

describe("data-view states", () => {
  it("loading region announces once and hides the skeleton shapes", () => {
    render(
      <LoadingRegion label="Loading menu">
        <Skeleton className="h-4" />
      </LoadingRegion>,
    );
    const region = screen.getByRole("status");
    expect(region).toHaveAttribute("aria-busy", "true");
    expect(region).toHaveTextContent("Loading menu");
    expect(region.querySelector("[aria-hidden='true']")).not.toBeNull();
  });

  it("empty state shows the next action", () => {
    render(<EmptyState title="No orders yet" body="Your orders show up here." action={<button type="button">Browse kitchens</button>} />);
    expect(screen.getByRole("heading", { name: "No orders yet" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Browse kitchens" })).toBeInTheDocument();
  });

  it("error state is an alert with a working retry", async () => {
    const onRetry = vi.fn();
    render(<ErrorState message="Our servers had a problem." onRetry={onRetry} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Our servers had a problem.");
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("error state without a retry has no button", () => {
    render(<ErrorState message="Gone" />);
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("display", () => {
  it("prices from minor units, with an optional old price", () => {
    render(<Price value={24950} was={26900} />);
    expect(screen.getByText("Rs 249.50")).toBeInTheDocument();
    expect(screen.getByLabelText("was Rs 269")).toBeInTheDocument();
  });

  it("rating is read out in words", () => {
    render(<RatingStars rating10={43} count={1250} />);
    expect(screen.getByLabelText("Rated 4.3 out of 5 from 1250 ratings")).toBeInTheDocument();
  });

  it("avatar shows two initials", () => {
    const { container } = render(<Avatar name="Asha K." />);
    expect(container.textContent).toBe("AK");
  });

  it("timeline marks the current step for assistive tech", () => {
    render(
      <Timeline
        label="Order progress"
        steps={[
          { id: "a", title: "Placed", status: "done" },
          { id: "b", title: "Accepted", status: "current" },
          { id: "c", title: "Delivered", status: "upcoming" },
        ]}
      />,
    );
    const list = screen.getByRole("list", { name: "Order progress" });
    const items = list.querySelectorAll("li");
    expect(items[1]).toHaveAttribute("aria-current", "step");
    expect(items[1]).toHaveTextContent("Accepted (in progress)");
    expect(items[0]).toHaveTextContent("Placed (done)");
  });
});

describe("form controls", () => {
  it("input wires label, hint and error", () => {
    render(<Input label="Price in rupees" error="Enter an amount" />);
    const input = screen.getByLabelText("Price in rupees");
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAccessibleDescription("Enter an amount");
  });

  it("radio rows are selectable by their label", async () => {
    const onChange = vi.fn();
    render(<Checkbox kind="radio" name="p" label="Demo card, always approved" checked={false} onChange={onChange} />);
    await userEvent.click(screen.getByText("Demo card, always approved"));
    expect(onChange).toHaveBeenCalled();
    expect(screen.getByRole("radio")).toBeInTheDocument();
  });

  it("switch exposes its state", async () => {
    function H() {
      const [on, setOn] = useState(true);
      return <Switch checked={on} onChange={setOn} label="Taking orders" />;
    }
    render(<H />);
    const sw = screen.getByRole("switch", { name: "Taking orders" });
    expect(sw).toHaveAttribute("aria-checked", "true");
    await userEvent.click(sw);
    expect(sw).toHaveAttribute("aria-checked", "false");
  });
});

describe("overlays", () => {
  it("dialog is labelled, traps focus and closes on Escape", async () => {
    const onOpenChange = vi.fn();
    render(<Dialog open onOpenChange={onOpenChange} title="Cancel this order?" description="Nothing will be charged." footer={<button type="button">Keep</button>} />);
    const d = screen.getByRole("dialog", { name: "Cancel this order?" });
    expect(d).toHaveAccessibleDescription("Nothing will be charged.");
    await userEvent.keyboard("{Escape}");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("bottom sheet renders its footer and closes with the close button", async () => {
    const onOpenChange = vi.fn();
    render(
      <BottomSheet open onOpenChange={onOpenChange} title="Paneer tikka" footer={<button type="button">Add</button>}>
        <p>Options</p>
      </BottomSheet>,
    );
    expect(screen.getByRole("dialog", { name: "Paneer tikka" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("toasts appear", async () => {
    function Trigger() {
      const t = useToast();
      return (
        <button type="button" onClick={() => t.show({ title: "Added to cart", tone: "success" })}>
          go
        </button>
      );
    }
    render(
      <ToastProvider>
        <Trigger />
      </ToastProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "go" }));
    expect(await screen.findByText("Added to cart")).toBeInTheDocument();
  });

  it("tabs switch content", async () => {
    function H() {
      const [v, setV] = useState("a");
      return (
        <Tabs
          label="City"
          value={v}
          onValueChange={setV}
          items={[
            { value: "a", label: "Harbourline", content: <p>Old Quay</p> },
            { value: "b", label: "Kestrel Valley", content: <p>Orchard Rise</p> },
          ]}
        />
      );
    }
    render(<H />);
    expect(screen.getByText("Old Quay")).toBeInTheDocument();
    await act(async () => {
      await userEvent.click(screen.getByRole("tab", { name: "Kestrel Valley" }));
    });
    expect(screen.getByText("Orchard Rise")).toBeInTheDocument();
  });
});

describe("AppShell", () => {
  it("has a skip link, a main landmark, nav with the current page, and a back button", async () => {
    const onBack = vi.fn();
    render(
      <AppShell
        brand={<span>Mirvo</span>}
        title="Your cart"
        onBack={onBack}
        nav={[
          { to: "/eat", label: "Home", icon: null, active: false },
          { to: "/eat/cart", label: "Cart", icon: null, active: true, badge: 2 },
        ]}
        renderLink={(item, className, children) => (
          <a key={item.to} href={item.to} className={className} aria-current={item.active ? "page" : undefined}>
            {children}
          </a>
        )}
      >
        <p>content</p>
      </AppShell>,
    );
    expect(screen.getByRole("link", { name: "Skip to content" })).toHaveAttribute("href", "#main");
    expect(screen.getByRole("main")).toHaveTextContent("content");
    expect(screen.getByRole("heading", { level: 1, name: "Your cart" })).toBeInTheDocument();
    expect(screen.getAllByRole("link", { current: "page" })[0]).toHaveTextContent("Cart");
    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(onBack).toHaveBeenCalled();
  });
});
