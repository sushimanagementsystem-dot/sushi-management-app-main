import { Module } from "@nestjs/common";
import { PurchasingScanService } from "./purchasing-scan.service.js";

// The scan has no timer: StocktakeReviewService and ActionInboxController call it
// (ActionInboxService's live kioskBreakdown re-derivation uses the shared
// computeItemTrigger util directly, not this service).
@Module({
    providers: [PurchasingScanService],
    exports: [PurchasingScanService],
})
export class PurchasingModule {}
