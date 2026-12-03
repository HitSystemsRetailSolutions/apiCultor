import { helpersService } from './helpers.service';

describe('supplier VAT identifiers used by Apicultor', () => {
    const helpers = new helpersService();

    it.each([
        ['ie 1234567 a', 'IE1234567A'],
        ['IE1234567AB', 'IE1234567AB'],
        ['IE1Z23456A', 'IE1Z23456A'],
        ['B12345678', 'B12345678'],
    ])('normalizes %s', (input, expected) => {
        expect(helpers.normalizeNIF(input)).toBe(expected);
    });

    it('rejects a malformed Irish VAT identifier', () => {
        expect(() => helpers.normalizeNIF('IE1234A')).toThrow('NIF inválido');
    });
});
