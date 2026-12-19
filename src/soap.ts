import './runtime.js';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { Router } from './app.js';
import type { RequestContext } from './context.js';
import type { Authenticator } from './security.js';
type Scalar = 'string' | 'int' | 'float' | 'boolean';
const NS = 'http://schemas.xmlsoap.org/soap/envelope/';
const escape = (value: unknown) =>
  String(value).replace(
    /[&<>"']/g,
    (char) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&apos;',
      })[char]!,
  );
export class SOAPService {
  private readonly operations = new Map<
    string,
    {
      args: Record<string, Scalar>;
      result: Scalar;
      handler: (
        args: Record<string, unknown>,
        context: RequestContext,
      ) => unknown | Promise<unknown>;
    }
  >();
  constructor(
    readonly name: string,
    readonly targetNamespace = 'urn:lenjs:soap',
  ) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
      throw new Error('Invalid SOAP service name');
  }
  operation(
    name: string,
    args: Record<string, Scalar>,
    result: Scalar,
    handler: (
      args: Record<string, unknown>,
      context: RequestContext,
    ) => unknown | Promise<unknown>,
  ): this {
    if (
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ||
      this.operations.has(name) ||
      Object.keys(args).some((key) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
    )
      throw new Error('Invalid or duplicate SOAP operation');
    this.operations.set(name, { args, result, handler });
    return this;
  }
  private convert(value: unknown, type: Scalar): unknown {
    if (typeof value !== 'string')
      throw new Error('Expected scalar SOAP parameter');
    if (type === 'string') return value;
    if (type === 'boolean') {
      if (!['true', 'false', '1', '0'].includes(value))
        throw new Error('Invalid boolean');
      return value === 'true' || value === '1';
    }
    const number = Number(value);
    if (
      !value.trim() ||
      !Number.isFinite(number) ||
      (type === 'int' && !Number.isSafeInteger(number))
    )
      throw new Error('Invalid number');
    return number;
  }
  wsdl(address: string): string {
    const scalar = (type: Scalar) => (type === 'float' ? 'double' : type);
    const types = [...this.operations]
      .map(
        ([name, op]) =>
          `<xsd:element name="${name}"><xsd:complexType><xsd:sequence>${Object.entries(
            op.args,
          )
            .map(
              ([key, type]) =>
                `<xsd:element name="${key}" type="xsd:${scalar(type)}"/>`,
            )
            .join(
              '',
            )}</xsd:sequence></xsd:complexType></xsd:element><xsd:element name="${name}Response"><xsd:complexType><xsd:sequence><xsd:element name="result" type="xsd:${scalar(op.result)}"/></xsd:sequence></xsd:complexType></xsd:element>`,
      )
      .join('');
    const messages = [...this.operations.keys()]
      .map(
        (name) =>
          `<message name="${name}Request"><part name="parameters" element="tns:${name}"/></message><message name="${name}Response"><part name="parameters" element="tns:${name}Response"/></message>`,
      )
      .join('');
    const port = [...this.operations.keys()]
      .map(
        (name) =>
          `<operation name="${name}"><input message="tns:${name}Request"/><output message="tns:${name}Response"/></operation>`,
      )
      .join('');
    const bindings = [...this.operations.keys()]
      .map(
        (name) =>
          `<operation name="${name}"><soap:operation soapAction="${escape(this.targetNamespace)}/${name}"/><input><soap:body use="literal"/></input><output><soap:body use="literal"/></output></operation>`,
      )
      .join('');
    return `<?xml version="1.0"?><definitions xmlns="http://schemas.xmlsoap.org/wsdl/" xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap/" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:tns="${escape(this.targetNamespace)}" targetNamespace="${escape(this.targetNamespace)}"><types><xsd:schema targetNamespace="${escape(this.targetNamespace)}">${types}</xsd:schema></types>${messages}<portType name="${this.name}Port">${port}</portType><binding name="${this.name}Binding" type="tns:${this.name}Port"><soap:binding style="document" transport="http://schemas.xmlsoap.org/soap/http"/>${bindings}</binding><service name="${this.name}"><port name="${this.name}Port" binding="tns:${this.name}Binding"><soap:address location="${escape(address)}"/></port></service></definitions>`;
  }
  router(options: { path?: string; auth?: Authenticator | null } = {}): Router {
    const router = new Router({
        ...('auth' in options ? { auth: options.auth! } : {}),
        tagName: 'SOAP',
      }),
      path = options.path ?? '/soap';
    router.get(
      path,
      (req) =>
        new Response(this.wsdl(req.request.url.split('?')[0]!), {
          headers: { 'content-type': 'text/xml; charset=utf-8' },
        }),
    );
    router.post(path, async (req) => {
      try {
        const xml = new TextDecoder().decode(req.rawBody);
        if (
          xml.length > 1048576 ||
          /<!DOCTYPE|<!ENTITY/i.test(xml) ||
          XMLValidator.validate(xml) !== true
        )
          throw new Error('Invalid XML');
        const parsed = new XMLParser({
          ignoreAttributes: false,
          processEntities: false,
          parseTagValue: false,
          trimValues: true,
        }).parse(xml) as Record<string, unknown>;
        const key = Object.keys(parsed).find((key) =>
          /^(?:[A-Za-z_][\w.-]*:)?Envelope$/.test(key),
        );
        if (!key) throw new Error('Missing envelope');
        const envelope = parsed[key] as Record<string, unknown>,
          prefix = key.includes(':') ? key.split(':')[0]! + ':' : '';
        if (
          envelope[prefix ? `@_xmlns:${prefix.slice(0, -1)}` : '@_xmlns'] !== NS
        )
          throw new Error('Unsupported SOAP namespace');
        const body = envelope[`${prefix}Body`] as Record<string, unknown>;
        if (!body || typeof body !== 'object' || Array.isArray(body))
          throw new Error('Missing body');
        const names = Object.keys(body).filter((key) => !key.startsWith('@_'));
        if (names.length !== 1) throw new Error('Expected one operation');
        const operationName = names[0]!.split(':').at(-1)!,
          operation = this.operations.get(operationName);
        if (!operation) throw new Error('Unknown operation');
        const payload = body[names[0]!] as Record<string, unknown>;
        if (!payload || typeof payload !== 'object' || Array.isArray(payload))
          throw new Error('Invalid operation arguments');
        const qualified = names[0]!,
          operationPrefix = qualified.includes(':')
            ? qualified.split(':')[0]!
            : '';
        const namespaceAttribute = operationPrefix
          ? '@_xmlns:' + operationPrefix
          : '@_xmlns';
        if (
          (payload[namespaceAttribute] ??
            body[namespaceAttribute] ??
            envelope[namespaceAttribute]) !== this.targetNamespace
        )
          throw new Error('Unexpected operation namespace');
        const actual = Object.fromEntries(
          Object.entries(payload)
            .filter(([key]) => !key.startsWith('@_'))
            .map(([key, value]) => [key.split(':').at(-1)!, value]),
        );
        if (Object.keys(actual).length !== Object.keys(operation.args).length)
          throw new Error('Unexpected arguments');
        const args = Object.fromEntries(
          Object.entries(operation.args).map(([name, type]) => [
            name,
            this.convert(actual[name], type),
          ]),
        );
        const value = await operation.handler(args, req);
        const result = this.convert(String(value), operation.result);
        return new Response(
          `<?xml version="1.0"?><soap:Envelope xmlns:soap="${NS}"><soap:Body><${operationName}Response xmlns="${escape(this.targetNamespace)}"><result>${escape(result)}</result></${operationName}Response></soap:Body></soap:Envelope>`,
          { headers: { 'content-type': 'text/xml; charset=utf-8' } },
        );
      } catch {
        return new Response(
          `<?xml version="1.0"?><soap:Envelope xmlns:soap="${NS}"><soap:Body><soap:Fault><faultcode>soap:Client</faultcode><faultstring>SOAP request failed</faultstring></soap:Fault></soap:Body></soap:Envelope>`,
          {
            status: 500,
            headers: { 'content-type': 'text/xml; charset=utf-8' },
          },
        );
      }
    });
    return router;
  }
}
