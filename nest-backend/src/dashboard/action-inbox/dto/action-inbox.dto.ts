import { IsArray, IsBoolean, IsIn, IsInt, IsISO8601, IsNumber, IsObject, IsOptional, IsPositive, IsString, Max, MaxLength, Min, MinLength } from "class-validator";

export class BootstrapActionInboxDto {
    @IsOptional()
    @IsString()
    status?: string;

    @IsOptional()
    @IsString()
    category?: string;

    @IsOptional()
    @IsString()
    priority?: string;

    @IsOptional()
    @IsString()
    kioskId?: string;

    @IsOptional()
    @IsBoolean()
    includeClosed?: boolean;

    /** Only actions created at or after this instant / before this instant (ISO 8601). The browser computes
     * them from its own calendar day, so "Today" means the viewer's today, not the server's (UTC). */
    @IsOptional()
    @IsISO8601()
    createdFrom?: string;

    @IsOptional()
    @IsISO8601()
    createdTo?: string;

    @IsOptional()
    @IsInt()
    @Min(1)
    page?: number;

    @IsOptional()
    @IsInt()
    @Min(1)
    @Max(200)
    pageSize?: number;

    @IsOptional()
    @IsIn(["general", "orders"])
    view?: "general" | "orders";

    @IsOptional()
    @IsString()
    @MaxLength(100)
    search?: string;

    @IsOptional()
    @IsIn(["SENT", "FAILED", "NOT_SENT"])
    emailStatus?: "SENT" | "FAILED" | "NOT_SENT";
}

export class OwnerActionIdDto {
    @IsString()
    @MinLength(1)
    ownerActionId!: string;
}

export class UpdateOwnerActionDto extends OwnerActionIdDto {
    @IsObject()
    changes!: Record<string, unknown>;
}

export class UpdateRequestDto {
    @IsString()
    @MinLength(1)
    requestId!: string;

    @IsObject()
    changes!: Record<string, unknown>;

    @IsOptional()
    @IsString()
    ownerActionId?: string;
}

export class StocktakeHeaderIdDto {
    @IsString()
    @MinLength(1)
    stocktakeHeaderId!: string;
}

export class SaveStocktakeLineDto extends StocktakeHeaderIdDto {
    @IsOptional()
    isNew?: boolean;

    @IsObject()
    line!: Record<string, unknown>;
}

export class StocktakeLineIdDto {
    @IsString()
    @MinLength(1)
    stocktakeLineId!: string;
}

export class TransferIdDto {
    @IsString()
    @MinLength(1)
    transferId!: string;
}

export class UpdateStockTransferDto extends TransferIdDto {
    @IsObject()
    changes!: Record<string, unknown>;
}

export class TransferIdsDto {
    @IsArray()
    @IsString({ each: true })
    transferIds!: string[];
}

export class DeliveryHeaderIdDto {
    @IsString()
    @MinLength(1)
    deliveryHeaderId!: string;
}

export class SaveInvoiceLineDto extends DeliveryHeaderIdDto {
    @IsOptional()
    isNew?: boolean;

    @IsObject()
    line!: Record<string, unknown>;
}

export class UpdateInvoiceDeliveryDateDto extends DeliveryHeaderIdDto {
    @IsString()
    @MinLength(1)
    deliveryDate!: string;
}

export class InvoiceLineIdDto {
    @IsString()
    @MinLength(1)
    invoiceLineId!: string;
}

export class CorrectInvoiceLineDto extends InvoiceLineIdDto {
    @IsNumber()
    @IsPositive()
    qty!: number;

    @IsOptional()
    @IsNumber()
    unitCost?: number;
}

export class ReviewAuditAnswerDto {
    @IsString()
    @MinLength(1)
    auditAnswerId!: string;

    @IsIn(["ACCEPT", "OVERRIDE_PASS", "OVERRIDE_FAIL", "EVIDENCE_INSUFFICIENT"])
    decision!: string;

    @IsOptional()
    @IsString()
    note?: string;
}

export class ReviewAuditCorrectionDto {
    @IsString()
    @MinLength(1)
    auditCorrectionId!: string;

    @IsIn(["ACCEPT", "REJECT"])
    decision!: string;
}

export class ReuploadInvoiceFileDto extends DeliveryHeaderIdDto {
    @IsString()
    @MinLength(1)
    deliveryFileId!: string;

    // { base64, mimeType, name } — same shape every kiosk photo upload sends; checked in InvoiceFileService.
    @IsObject()
    file!: { base64: string; mimeType: string; name: string };
}
