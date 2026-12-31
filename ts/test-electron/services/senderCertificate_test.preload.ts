// Copyright 2021 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// We allow `any`s because it's arduous to set up "real" WebAPIs and storages.
/* eslint-disable @typescript-eslint/no-explicit-any */

import { assert } from 'chai';
import * as sinon from 'sinon';

import {
  IdentityKeyPair,
  SenderCertificate,
  ServerCertificate,
} from '@signalapp/libsignal-client';

import { explodePromise } from '../../util/explodePromise.std.js';
import * as Bytes from '../../Bytes.std.js';
import { SenderCertificateMode } from '../../textsecure/OutgoingMessage.preload.js';

import {
  SENDER_CERTIFICATE_EXPIRATION_BUFFER,
  SenderCertificateService,
} from '../../services/senderCertificate.preload.js';
import { DAY } from '../../util/durations/constants.std.js';

describe('SenderCertificateService', () => {
  let fakeValidCertificate: SenderCertificate;
  let fakeValidEncodedCertificate: Uint8Array;
  let fakeValidCertificateExpiry: number;
  let fakeServer: any;
  let fakeEvents: Pick<typeof window.Whisper.events, 'on' | 'off'>;
  let fakeStorage: any;

  function initializeTestService(): SenderCertificateService {
    const result = new SenderCertificateService();
    result.initialize({
      server: fakeServer,
      events: fakeEvents,
      storage: fakeStorage,
    });
    return result;
  }

  beforeEach(() => {
    const fakeTrustRoot = IdentityKeyPair.generate();
    const fakeServerKey = IdentityKeyPair.generate();
    const fakeSenderIdentityKey = IdentityKeyPair.generate();
    const fakeServerCert = ServerCertificate.new(
      1,
      fakeServerKey.publicKey,
      fakeTrustRoot.privateKey
    );

    fakeValidCertificateExpiry = Date.now() + 7 * DAY;
    fakeValidCertificate = SenderCertificate.new(
      'aaaaaaaa-7000-11eb-b32a-33b8a8a487a6',
      null,
      2,
      fakeSenderIdentityKey.publicKey,
      fakeValidCertificateExpiry,
      fakeServerCert,
      fakeServerKey.privateKey
    );
    fakeValidEncodedCertificate = fakeValidCertificate.serialize();

    fakeServer = {
      isOnline: () => true,
      getSenderCertificate: sinon.stub().resolves({
        certificate: Bytes.toBase64(fakeValidEncodedCertificate),
      }),
    };

    fakeEvents = {
      on: sinon.stub(),
      off: sinon.stub(),
    } as unknown as typeof fakeEvents;

    fakeStorage = {
      get: sinon.stub(),
      put: sinon.stub().resolves(),
      remove: sinon.stub().resolves(),
    };
    fakeStorage.get
      .withArgs('uuid_id')
      .returns('aaaaaaaa-7000-11eb-b32a-33b8a8a487a6.2');
    fakeStorage.get.withArgs('password').returns('abc123');
  });

  describe('get', () => {
    it('returns valid yes-E164 certificates from storage if they exist', async () => {
      const cert = {
        expires: fakeValidCertificateExpiry,
        serialized: new Uint8Array(2),
      };
      fakeStorage.get.withArgs('senderCertificate').returns(cert);

      const service = initializeTestService();

      assert.strictEqual(
        await service.get(SenderCertificateMode.WithE164),
        cert
      );

      sinon.assert.notCalled(fakeStorage.put);
    });

    it('returns valid no-E164 certificates from storage if they exist', async () => {
      const cert = {
        expires: fakeValidCertificateExpiry,
        serialized: new Uint8Array(2),
      };
      fakeStorage.get.withArgs('senderCertificateNoE164').returns(cert);

      const service = initializeTestService();

      assert.strictEqual(
        await service.get(SenderCertificateMode.WithoutE164),
        cert
      );

      sinon.assert.notCalled(fakeStorage.put);
    });

    it('returns and stores a newly-fetched yes-E164 certificate if none was in storage', async () => {
      const service = initializeTestService();

      assert.deepEqual(await service.get(SenderCertificateMode.WithE164), {
        expires: fakeValidCertificateExpiry,
        serialized: fakeValidEncodedCertificate,
      });

      sinon.assert.calledWithMatch(fakeStorage.put, 'senderCertificate', {
        expires: fakeValidCertificateExpiry,
        serialized: Buffer.from(fakeValidEncodedCertificate),
      });

      sinon.assert.calledWith(fakeServer.getSenderCertificate, false);
    });

    it('returns and stores a newly-fetched no-E164 certificate if none was in storage', async () => {
      const service = initializeTestService();

      assert.deepEqual(await service.get(SenderCertificateMode.WithoutE164), {
        expires: fakeValidCertificateExpiry,
        serialized: fakeValidEncodedCertificate,
      });

      sinon.assert.calledWithMatch(fakeStorage.put, 'senderCertificateNoE164', {
        expires: fakeValidCertificateExpiry,
        serialized: Buffer.from(fakeValidEncodedCertificate),
      });

      sinon.assert.calledWith(fakeServer.getSenderCertificate, true);
    });

    it('fetches new certificates if the value in storage has already expired', async () => {
      const service = initializeTestService();

      fakeStorage.get.withArgs('senderCertificate').returns({
        expires: Date.now() + SENDER_CERTIFICATE_EXPIRATION_BUFFER - 1,
        serialized: new Uint8Array(2),
      });

      await service.get(SenderCertificateMode.WithE164);

      sinon.assert.called(fakeServer.getSenderCertificate);
    });

    it('fetches new certificates if the value in storage is invalid', async () => {
      const service = initializeTestService();

      fakeStorage.get.withArgs('senderCertificate').returns({
        serialized: 'not an uint8array',
      });

      await service.get(SenderCertificateMode.WithE164);

      sinon.assert.called(fakeServer.getSenderCertificate);
    });

    it('only hits the server once per certificate type when requesting many times', async () => {
      const service = initializeTestService();

      await Promise.all([
        service.get(SenderCertificateMode.WithE164),
        service.get(SenderCertificateMode.WithoutE164),
        service.get(SenderCertificateMode.WithE164),
        service.get(SenderCertificateMode.WithoutE164),
        service.get(SenderCertificateMode.WithE164),
        service.get(SenderCertificateMode.WithoutE164),
        service.get(SenderCertificateMode.WithE164),
        service.get(SenderCertificateMode.WithoutE164),
      ]);

      sinon.assert.calledTwice(fakeServer.getSenderCertificate);
    });

    it('hits the server again after a request has completed', async () => {
      const service = initializeTestService();

      await service.get(SenderCertificateMode.WithE164);
      sinon.assert.calledOnce(fakeServer.getSenderCertificate);
      await service.get(SenderCertificateMode.WithE164);

      sinon.assert.calledTwice(fakeServer.getSenderCertificate);
    });

    it('returns undefined if the request to the server fails', async () => {
      const service = initializeTestService();

      fakeServer.getSenderCertificate.rejects(new Error('uh oh'));

      assert.isUndefined(await service.get(SenderCertificateMode.WithE164));
    });

    it('returns undefined if the server returns an already-expired certificate', async () => {
      const service = initializeTestService();

      const fakeTrustRoot = IdentityKeyPair.generate();
      const fakeServerKey = IdentityKeyPair.generate();
      const fakeSenderIdentityKey = IdentityKeyPair.generate();
      const fakeServerCert = ServerCertificate.new(
        1,
        fakeServerKey.publicKey,
        fakeTrustRoot.privateKey
      );

      const expiry = Date.now() - 1000;
      const expiredCertificate = SenderCertificate.new(
        'aaaaaaaa-7000-11eb-b32a-33b8a8a487a6',
        null,
        1,
        fakeSenderIdentityKey.publicKey,
        expiry,
        fakeServerCert,
        fakeServerKey.privateKey
      );

      fakeServer.getSenderCertificate.resolves({
        certificate: Bytes.toBase64(expiredCertificate.serialize()),
      });

      assert.isUndefined(await service.get(SenderCertificateMode.WithE164));
    });
  });

  describe('clear', () => {
    const certificate = () => ({
      certificate: Bytes.toBase64(fakeValidEncodedCertificate),
    });

    it('erases storage without waiting for a fetch that waits to be online', async () => {
      let isOnline = false;
      let goOnline: (() => void) | undefined;
      fakeServer.isOnline = () => isOnline;
      fakeEvents.on = ((_event: string, listener: () => void) => {
        goOnline = listener;
      }) as typeof fakeEvents.on;
      const service = initializeTestService();
      const fetched = service.get(SenderCertificateMode.WithE164);

      await service.clear();

      sinon.assert.calledWith(fakeStorage.remove, 'senderCertificate');
      sinon.assert.calledWith(fakeStorage.remove, 'senderCertificateNoE164');
      sinon.assert.notCalled(fakeServer.getSenderCertificate);

      // Whoever has asked before still gets an answer.
      isOnline = true;
      assert.isDefined(goOnline);
      goOnline?.();
      assert.strictEqual((await fetched)?.expires, fakeValidCertificateExpiry);
    });

    it('does not save the result of a request that began before', async () => {
      const old = explodePromise<ReturnType<typeof certificate>>();
      const current = explodePromise<ReturnType<typeof certificate>>();
      fakeServer.getSenderCertificate.onFirstCall().returns(old.promise);
      fakeServer.getSenderCertificate.onSecondCall().returns(current.promise);
      const service = initializeTestService();
      const first = service.get(SenderCertificateMode.WithE164);
      await Promise.resolve();

      await service.clear();
      const second = service.get(SenderCertificateMode.WithE164);

      old.resolve(certificate());
      await first;
      sinon.assert.notCalled(fakeStorage.put);

      // The old one has not taken the place of the new one either.
      const third = service.get(SenderCertificateMode.WithE164);
      current.resolve(certificate());
      await Promise.all([second, third]);
      sinon.assert.calledTwice(fakeServer.getSenderCertificate);
      sinon.assert.calledOnce(fakeStorage.put);
    });
  });
});
