import axios from 'axios';
import type { getTokenService } from '../../connection/getToken.service';
import type { runSqlService } from '../../connection/sqlConnection.service';
import type { helpersService } from '../../helpers/helpers.service';
import { vendorsService } from './vendors.service';

jest.mock('axios');
jest.mock('mqtt', () => ({ connect: () => ({ publish: jest.fn() }) }));

const company = '11111111-1111-4111-8111-111111111111';
const destination = [company, 'fixture-client', 'fixture-secret', 'fixture-tenant', 'fixture-environment'] as const;
const methodId = 'c31926e9-16be-48ff-9335-6079cbc7f680';
const get = jest.mocked(axios.get);
const post = jest.mocked(axios.post);

function setup() {
  const tokens = { getToken2: jest.fn().mockResolvedValue('fixture-token') };
  return new vendorsService(tokens as unknown as getTokenService, {} as runSqlService, {} as helpersService);
}

describe('Supplier remittance payment method', () => {
  beforeEach(() => {
    get.mockReset();
    post.mockReset();
  });

  it('resolves the supplier code to the existing REMESA method in the target company', async () => {
    get.mockResolvedValueOnce({ data: { value: [{ id: methodId }] } });
    await expect(setup().getPaymentMethodId('7', ...destination)).resolves.toBe(methodId);
    expect(get).toHaveBeenCalledWith(
      expect.stringContaining(`/companies(${company})/paymentMethods?$filter=code eq 'REMESA'`),
      expect.any(Object),
    );
    expect(post).not.toHaveBeenCalled();
  });

  it('creates REMESA without a balancing account when the target company lacks it', async () => {
    get.mockResolvedValueOnce({ data: { value: [] } });
    post.mockResolvedValueOnce({ data: { id: methodId } });
    await expect(setup().getPaymentMethodId('7', ...destination)).resolves.toBe(methodId);
    expect(post).toHaveBeenCalledWith(
      expect.stringContaining(`/companies(${company})/paymentMethods`),
      { code: 'REMESA', displayName: 'Remesa' },
      expect.any(Object),
    );
  });

  it('recovers the ID after a concurrent creation and propagates an unconfirmed failure', async () => {
    const service = setup();
    const missing = { data: { value: [] } };
    get.mockResolvedValueOnce(missing).mockResolvedValueOnce({ data: { value: [{ id: methodId }] } });
    post.mockRejectedValueOnce(new Error('Already exists'));
    await expect(service.getPaymentMethodId('7', ...destination)).resolves.toBe(methodId);

    get.mockResolvedValueOnce(missing).mockResolvedValueOnce(missing);
    post.mockRejectedValueOnce(new Error('Cannot create'));
    await expect(service.getPaymentMethodId('7', ...destination)).rejects.toThrow('Cannot create');
  });
});
