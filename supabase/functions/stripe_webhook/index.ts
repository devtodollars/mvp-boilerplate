import { processWebhookRequest } from "../_shared/stripe.ts";
import { captureException } from "../_shared/sentry.ts";
import Stripe from "stripe";
import {
  deletePriceRecord,
  deleteProductRecord,
  insertCheckoutSession,
  manageSubscriptionStatusChange,
  upsertPriceRecord,
  upsertProductRecord,
} from "../_shared/supabase.ts";

const relevantEvents = new Set([
  "product.created",
  "product.updated",
  "product.deleted",
  "price.created",
  "price.updated",
  "price.deleted",
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
]);
Deno.serve(async (req) => {
  let event: Stripe.Event;
  try {
    event = await processWebhookRequest(req);
    console.log(`🔔  Webhook received: ${event.type}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(`❌ Error message: ${message}`);
    // A request without a Stripe-Signature header is not from Stripe (scanners,
    // stray requests), so it is not worth reporting. A signed request that fails
    // verification usually means STRIPE_WEBHOOK_SIGNING_SECRET does not match
    // the endpoint in Stripe, and then every real webhook fails and
    // subscriptions stop syncing. These are grouped into one issue as warnings,
    // so a Sentry alert on its frequency catches a wrong secret after a deploy.
    if (!Deno.env.get("STRIPE_WEBHOOK_SIGNING_SECRET")) {
      await captureException(err, {
        tags: { webhook_failure: "missing_signing_secret" },
      });
    } else if (req.headers.get("Stripe-Signature")) {
      await captureException(err, {
        level: "warning",
        tags: { webhook_failure: "invalid_signature" },
        fingerprint: ["stripe-webhook-invalid-signature"],
      });
    }
    return new Response(`Webhook Error: ${message}`, { status: 400 });
  }

  if (relevantEvents.has(event.type)) {
    try {
      switch (event.type) {
        case "product.created":
        case "product.updated":
          await upsertProductRecord(event.data.object as Stripe.Product);
          break;
        case "price.created":
        case "price.updated":
          await upsertPriceRecord(event.data.object as Stripe.Price);
          break;
        case "price.deleted":
          await deletePriceRecord(event.data.object as Stripe.Price);
          break;
        case "product.deleted":
          await deleteProductRecord(event.data.object as Stripe.Product);
          break;
        case "customer.subscription.created":
        case "customer.subscription.updated":
        case "customer.subscription.deleted": {
          const subscription = event.data.object as Stripe.Subscription;
          await manageSubscriptionStatusChange(
            subscription.id,
            subscription.customer as string,
            event.type === "customer.subscription.created",
          );
          break;
        }
        case "checkout.session.completed": {
          const checkoutSession = event.data.object as Stripe.Checkout.Session;
          await insertCheckoutSession(checkoutSession);
          if (checkoutSession.mode === "subscription") {
            const subscriptionId = checkoutSession.subscription;
            await manageSubscriptionStatusChange(
              subscriptionId as string,
              checkoutSession.customer as string,
              true,
            );
          }
          break;
        }
        default:
          throw new Error("Unhandled relevant event!");
      }
    } catch (error) {
      console.log(error);
      await captureException(error, {
        tags: { stripe_event_type: event.type, stripe_event_id: event.id },
      });
      return new Response(
        "Webhook handler failed. View your supabase function logs.",
        {
          status: 400,
        },
      );
    }
  } else {
    // Acknowledge events we do not handle so Stripe does not retry them.
    return new Response(`Unsupported event type: ${event.type}`, {
      status: 200,
    });
  }
  return new Response(JSON.stringify({ received: true }));
});
