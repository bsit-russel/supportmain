import type { MailboxConnector, MailConnectorFactory } from './connector';

/**
 * Picks the mailbox type chosen in Admin, SSO Provider: one at a time (an organisation does not
 * read two mailbox types). The choice is looked up each time, so a change needs no restart.
 */
export class ProviderConnectorFactory implements MailConnectorFactory {
  constructor(
    private readonly provider: () => Promise<'microsoft' | 'google'>,
    private readonly microsoft: MailConnectorFactory,
    private readonly google: MailConnectorFactory,
  ) {}

  async forMailbox(address: string): Promise<MailboxConnector | null> {
    const factory = (await this.provider()) === 'google' ? this.google : this.microsoft;
    return factory.forMailbox(address);
  }
}
