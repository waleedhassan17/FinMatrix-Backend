import { Injectable, OnModuleInit } from '@nestjs/common';
import { InvoicePdfService } from './invoice-pdf.service';
import {
  DocumentRenderer,
  DocumentRendererRegistry,
  RenderedDocument,
} from '../messaging/document-renderer.registry';

/**
 * The invoice PDF (InvoicePdfService) as a FinMatrix Connect attachment — the
 * same document GET /invoices/:id/pdf returns.
 */
@Injectable()
export class InvoiceDocumentRenderer implements DocumentRenderer, OnModuleInit {
  readonly name = 'invoice';

  constructor(
    private readonly registry: DocumentRendererRegistry,
    private readonly pdf: InvoicePdfService,
  ) {}

  onModuleInit() {
    this.registry.register(this);
  }

  async render(
    companyId: string,
    args: Record<string, unknown>,
  ): Promise<RenderedDocument> {
    const { buffer, filename } = await this.pdf.render(
      companyId,
      String(args.invoiceId),
    );
    return { buffer, filename, mimeType: 'application/pdf' };
  }
}
