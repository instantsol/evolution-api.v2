import { performance } from 'node:perf_hooks';

import { InstanceDto } from '@api/dto/instance.dto';
import { BUCKET, deleteFile, getObjectBuffer, uploadFile } from '@api/integrations/storage/s3/libs/minio.server';
import { PrismaRepository } from '@api/repository/repository.service';
import { WAMonitoringService } from '@api/services/monitor.service';
import { SettingsService } from '@api/services/settings.service';
import { Integration } from '@api/types/wa.types';
import { Logger } from '@config/logger.config';
import { Prisma } from '@prisma/client';
import { calculateObjectSize } from 'bson';
import mimeTypes from 'mime-types';
import { join } from 'path';

const logger = new Logger('KwikController');

type SearchObject = {
  text_search: string;
  where: string[];
};

type keyId = { id: string };

export class KwikController {
  constructor(
    private readonly waMonitor: WAMonitoringService,
    private readonly settingsService: SettingsService,
    public readonly prismaRepository: PrismaRepository,
  ) {}

  private isTextMessage(messageType: any) {
    return [
      'senderKeyDistributionMessage',
      'conversation',
      'extendedTextMessage',
      'protocolMessage',
      'messageContextInfo',
    ].includes(messageType);
  }

  private async findOffsetByUUID(query: any, sortOrder: any, docUUID: string, batchSize = 1000) {
    const collection = this.prismaRepository.messageWithRemoteJid;

    let offset = 0;
    let found = false;

    while (!found) {
      // Fetch a batch of documents sorted as per the query
      const batch = await collection.findMany({
        where: query,
        orderBy: { messageTimestamp: 'desc' },
        skip: offset,
        take: batchSize,
      });

      //.orderBy(sortOrder).skip(offset).limit(batchSize).toArray();
      const index = batch.findIndex((doc) => (doc.key as keyId).id === docUUID);
      if (index !== -1) {
        // If the document is found in the batch, calculate its offset
        found = true;
        offset += index;
      } else if (batch.length < batchSize) {
        // If the batch is smaller than batchSize, we have exhausted the collection
        throw new Error(`Document with UUID ${docUUID} not found in the collection.`);
      } else {
        // Otherwise, move the offset forward by the batch size and continue searching
        offset += batchSize;
      }
    }

    return offset;
  }

  private firstMultipleBefore(X, Y) {
    return Math.floor(Y / X) * X;
  }

  private extractFileNameFromMediaUrl(mediaUrl?: string | null) {
    if (!mediaUrl) {
      return null;
    }

    try {
      let normalizedPath = decodeURIComponent(new URL(mediaUrl).pathname || '').replace(/^\/+/, '');
      const bucketName = BUCKET?.BUCKET_NAME;

      if (bucketName && normalizedPath.startsWith(`${bucketName}/`)) {
        normalizedPath = normalizedPath.substring(bucketName.length + 1);
      }

      if (normalizedPath.startsWith('evolution-api/')) {
        normalizedPath = normalizedPath.substring('evolution-api/'.length);
      }

      return normalizedPath || null;
    } catch {
      logger.warn(`Failed to parse mediaUrl for cleanup: ${mediaUrl}`);
      return null;
    }
  }

  private async deleteStoredMediaFiles(fileNames: string[]) {
    const uniqueFileNames = Array.from(new Set((fileNames || []).filter(Boolean)));
    const deletedFileNames: string[] = [];
    const failedFileNames: string[] = [];

    if (!BUCKET?.ENABLE || uniqueFileNames.length === 0) {
      return {
        attemptedCount: uniqueFileNames.length,
        deletedCount: 0,
        failedCount: 0,
        deletedFileNames,
        failedFileNames,
      };
    }

    for (const fileName of uniqueFileNames) {
      try {
        const result = await deleteFile('evolution-api', fileName);
        const failed = result instanceof Error || (result && typeof (result as any).message === 'string');

        if (failed) {
          failedFileNames.push(fileName);
        } else {
          deletedFileNames.push(fileName);
        }
      } catch (error) {
        logger.error(['Error deleting media file from bucket', fileName, error?.message, error?.stack]);
        failedFileNames.push(fileName);
      }
    }

    return {
      attemptedCount: uniqueFileNames.length,
      deletedCount: deletedFileNames.length,
      failedCount: failedFileNames.length,
      deletedFileNames,
      failedFileNames,
    };
  }

  public async messageOffset(
    { instanceName }: InstanceDto,
    messageTimestamp: number,
    remoteJid: string,
    sort: any,
    take: number,
    docUUID: string,
  ) {
    const instance = await this.prismaRepository.instance.findFirst({ where: { name: instanceName } });

    const query = {
      remotejid: remoteJid,
      messageTimestamp: { gte: messageTimestamp },
      instanceId: instance.id,
    };

    const offset = await this.findOffsetByUUID(query, sort, docUUID);
    const multiple = this.firstMultipleBefore(take, offset);
    return multiple;
  }

  public async fetchChats(
    { instanceName }: InstanceDto,
    limit: number,
    skip: number,
    sort: any,
    messageTimestamp: number,
    remoteJid?: string,
  ) {
    //reprecated
    console.log(instanceName, limit, skip, sort, messageTimestamp, remoteJid);
    return [];
    // Get messages grouped by remoteJid, with latest message info

    // const msgs = await this.prismaRepository.messageWithRemoteJid.groupBy({
    //   by: 'remotejid', // TODO
    //   where: {
    //     instanceId: instanceName,
    //     ...(remoteJid ? { keyRemoteJid: remoteJid } : {}),
    //     messageTimestamp: {
    //       gte: messageTimestamp
    //     }
    //   },
    //   _min: {
    //     messageTimestamp: true,
    //     id: true
    //   },
    //   // _max: {
    //   //   messageTimestamp: true
    //   // }
    // });

    // // Extract chat IDs
    // const chat_id_list = msgs.map((m: any) => m.id);

    // // Fetch contacts for those chat IDs
    // const contacts = await this.prismaRepository.contact.findMany({
    //   where: {
    //     instanceId: instanceName,
    //     id: { in: chat_id_list }
    //   }
    // });

    //     const mm = msgs.map((msg: any) => {
    //       const [messageType] = msg.messageType;

    //       const chat_data = {
    //         id: msg.id,
    //         labels: [],
    //         owner: msg.instanceId,
    //         last_message_timestamp: msg.lastAllMsgTimestamp,
    //         message: this.isTextMessage(messageType) ? msg.message : null,
    //         message_type: messageType,
    //         fromMe: msg.key.fromMe,
    //         phone_num: null,
    //         profile_picture: null,
    //         name: null,
    //         sender: msg.name,
    //         type: null,
    //       };

    //       const info = msg._id.split('@');
    //       if (info[1] == 'g.us') {
    //         chat_data.type = 'GROUP';
    //         const group = groups[String(msg._id)];
    //         if (group) {
    //           chat_data.name = group.subject;
    //           chat_data.profile_picture = group.pictureUrl;
    //         }
    //       } else {
    //         const contact = contacts[String(msg._id)];
    //         chat_data.type = 'CONTACT';
    //         chat_data.phone_num = info[0];
    //         if (contact) {
    //           chat_data.name = contact.pushName;
    //           chat_data.profile_picture = contact.profilePictureUrl;
    //         }
    //       }

    //       return chat_data;
    //     });

    //     return mm;
  }
  public async cleanup({ instanceName }: InstanceDto) {
    const instance = await this.prismaRepository.instance.findFirst({ where: { name: instanceName } });

    await Promise.all([
      this.prismaRepository.message.deleteMany({ where: { instanceId: instance.id } }),
      this.prismaRepository.chat.deleteMany({ where: { instanceId: instance.id } }),
      this.prismaRepository.contact.deleteMany({ where: { instanceId: instance.id } }),
      this.prismaRepository.messageUpdate.deleteMany({ where: { instanceId: instance.id } }),
      this.prismaRepository.setting.deleteMany({ where: { instanceId: instance.id } }),
      this.prismaRepository.integrationSession.deleteMany({ where: { instanceId: instance.id } }),
    ]);

    return { status: 'ok' };
  }
  public async instanceInfo({ instanceName }: InstanceDto, messageTimestamp: number, fullFetch?: number) {
    const instance = await this.prismaRepository.instance.findFirst({ where: { name: instanceName } });
    const chatCount = await this.prismaRepository.messageWithRemoteJid.groupBy({
      by: 'remotejid', // equivalent to _id: '$key.remoteJid'
      where: {
        instanceId: instance.id,
        messageTimestamp: { gte: messageTimestamp },
      },
      _min: {
        instanceId: true,
        messageTimestamp: true,
        pushName: true,
      },
    });

    const rowCount = chatCount.length;

    if (fullFetch === 2) {
      let ended = false;
      const batchSize = 500;
      let totalSize = 0;
      let offset = 0;

      while (!ended) {
        const userMessages = await this.prismaRepository.message.findMany({
          where: { instanceId: instance.id, messageTimestamp: { gte: messageTimestamp } },
          orderBy: { messageTimestamp: 'desc' },
          take: batchSize,
        });

        userMessages.forEach(function (doc) {
          totalSize += calculateObjectSize(doc);
        });

        if (userMessages.length < batchSize) {
          ended = true;
        } else {
          offset += batchSize;
        }
      }
      logger.info(offset);
      await this.prismaRepository.setting.updateMany({ where: { id: instance.id }, data: { totalSize: totalSize } });
      return {
        chatCount: rowCount,
        totalSize: totalSize,
        newVal: 1,
      };
    } else {
      const settings = await this.prismaRepository.setting.findFirst({ where: { id: instance.id } });
      const totalSize = settings && settings.totalSize ? settings.totalSize : 0;

      return {
        chatCount: rowCount,
        totalSize: totalSize,
        newVal: 0,
      };
    }
  }
  public async cleanChats(instance: InstanceDto) {
    // Get settings from Prisma
    const instance_item = await this.prismaRepository.instance.findFirst({ where: { name: instance.instanceName } });
    const settings = await this.prismaRepository.setting.findUnique({
      where: { id: instance_item.id },
    });

    const initialConnection = settings?.initialConnection;

    if (initialConnection) {
      await this.prismaRepository.message.deleteMany({
        where: {
          instanceId: instance.instanceId,
          messageTimestamp: {
            lt: Math.floor(initialConnection.getTime() / 1000), // Prisma uses `lt` for "less than"
          },
        },
      });
    }

    return { status: 'ok' };
  }

  public async listMessagesBefore({ instanceName }: InstanceDto, beforeTimestamp: number, limit = 100, offset = 0) {
    const instance = await this.prismaRepository.instance.findFirst({ where: { name: instanceName } });

    if (!instance) {
      return { status: 'error', message: `instance not found: ${instanceName}` };
    }

    const normalizedBeforeTimestamp = Math.floor(Number(beforeTimestamp));
    const normalizedLimit = Math.min(Math.max(Math.floor(Number(limit || 100)), 1), 500);
    const normalizedOffset = Math.max(Math.floor(Number(offset || 0)), 0);

    const where = {
      instanceId: instance.id,
      messageTimestamp: {
        lt: normalizedBeforeTimestamp,
      },
    };

    const [candidateCount, messages] = await Promise.all([
      this.prismaRepository.message.count({ where }),
      this.prismaRepository.messageWithRemoteJid.findMany({
        where,
        orderBy: { messageTimestamp: 'asc' },
        take: normalizedLimit,
        skip: normalizedOffset,
        select: {
          id: true,
          key: true,
          pushName: true,
          messageType: true,
          messageTimestamp: true,
          remotejid: true,
          text: true,
          messageid: true,
          message: true,
        },
      }),
    ]);

    const messageIds = messages.map((message) => message.id);
    const medias = messageIds.length
      ? await this.prismaRepository.media.findMany({
          where: {
            instanceId: instance.id,
            messageId: { in: messageIds },
          },
          select: {
            id: true,
            messageId: true,
            fileName: true,
            type: true,
            mimetype: true,
          },
        })
      : [];

    const mediaByMessageId = medias.reduce(
      (accumulator, media) => {
        if (!accumulator[media.messageId]) {
          accumulator[media.messageId] = [];
        }
        accumulator[media.messageId].push(media);
        return accumulator;
      },
      {} as Record<string, Array<{ id: string; messageId: string; fileName: string; type: string; mimetype: string }>>,
    );

    return {
      status: 'ok',
      beforeTimestamp: normalizedBeforeTimestamp,
      candidateCount,
      returnedCount: messages.length,
      offset: normalizedOffset,
      hasMore: candidateCount > normalizedOffset + messages.length,
      messages: messages.map((message) => {
        const linkedMedia = mediaByMessageId[message.id] || [];
        const fallbackMediaFile = this.extractFileNameFromMediaUrl((message.message as any)?.mediaUrl);
        const mediaFiles = linkedMedia.map((media) => media.fileName);

        if (fallbackMediaFile && !mediaFiles.includes(fallbackMediaFile)) {
          mediaFiles.push(fallbackMediaFile);
        }

        return {
          id: message.id,
          messageId: message.messageid,
          remoteJid: message.remotejid,
          pushName: message.pushName,
          messageType: message.messageType,
          messageTimestamp: message.messageTimestamp,
          fromMe: (message.key as any)?.fromMe ?? null,
          text: message.text,
          mediaCount: mediaFiles.length,
          mediaFiles,
          mediaTypes: linkedMedia.map((media) => media.type),
        };
      }),
    };
  }

  public async deleteMessagesBefore({ instanceName }: InstanceDto, beforeTimestamp: number) {
    const instance = await this.prismaRepository.instance.findFirst({ where: { name: instanceName } });

    if (!instance) {
      return { status: 'error', message: `instance not found: ${instanceName}` };
    }

    const normalizedBeforeTimestamp = Math.floor(Number(beforeTimestamp));
    const batchSize = 500;
    let deletedCount = 0;
    let deletedMediaCount = 0;
    let deletedMediaFileCount = 0;
    let failedMediaFileCount = 0;
    const failedMediaFiles = new Set<string>();

    let hasMoreMessages = true;

    while (hasMoreMessages) {
      const messages = await this.prismaRepository.message.findMany({
        where: {
          instanceId: instance.id,
          messageTimestamp: {
            lt: normalizedBeforeTimestamp,
          },
        },
        orderBy: { messageTimestamp: 'asc' },
        take: batchSize,
        select: {
          id: true,
          message: true,
        },
      });

      if (!messages.length) {
        hasMoreMessages = false;
        continue;
      }

      const messageIds = messages.map((message) => message.id);
      const medias = await this.prismaRepository.media.findMany({
        where: {
          instanceId: instance.id,
          messageId: { in: messageIds },
        },
        select: {
          id: true,
          messageId: true,
          fileName: true,
        },
      });

      const mediaFileNames = new Set<string>();

      for (const media of medias) {
        if (media.fileName) {
          mediaFileNames.add(media.fileName);
        }
      }

      for (const message of messages) {
        const fallbackMediaFile = this.extractFileNameFromMediaUrl((message.message as any)?.mediaUrl);
        if (fallbackMediaFile) {
          mediaFileNames.add(fallbackMediaFile);
        }
      }

      const mediaDeletionResult = await this.deleteStoredMediaFiles(Array.from(mediaFileNames));
      deletedMediaFileCount += mediaDeletionResult.deletedCount;
      failedMediaFileCount += mediaDeletionResult.failedCount;
      mediaDeletionResult.failedFileNames.forEach((fileName) => failedMediaFiles.add(fileName));

      if (medias.length) {
        const deletedMedia = await this.prismaRepository.media.deleteMany({
          where: {
            id: { in: medias.map((media) => media.id) },
          },
        });
        deletedMediaCount += deletedMedia.count;
      }

      const deletedMessages = await this.prismaRepository.message.deleteMany({
        where: {
          id: { in: messageIds },
        },
      });
      deletedCount += deletedMessages.count;

      await this.prismaRepository.messageUpdate.deleteMany({
        where: {
          messageId: { in: messageIds },
        },
      });
    }

    return {
      status: 'ok',
      beforeTimestamp: normalizedBeforeTimestamp,
      deletedCount,
      deletedMediaCount,
      deletedMediaFileCount,
      failedMediaFileCount,
      failedMediaFiles: Array.from(failedMediaFiles).slice(0, 50),
      storageEnabled: BUCKET?.ENABLE === true,
    };
  }

  public async textSearch({ instanceName }: InstanceDto, query: SearchObject) {
    console.log('ignore search:', instanceName);
    const instances = await this.prismaRepository.instance.findMany({
      where: { name: { in: query.where } },
      select: { id: true, name: true },
    });
    const InstancesObject = Object.fromEntries(instances.map((instance) => [instance.id, instance.name]));
    const messages = await this.prismaRepository.messageWithRemoteJid.findMany({
      where: {
        instanceId: { in: Object.keys(InstancesObject) },
        text: { contains: query.text_search, mode: 'insensitive' },
      },
      orderBy: { messageTimestamp: 'desc' },
      take: 100,
    });
    const data = [];

    const phoneSearch = String(query.text_search || '').replace(/\D/g, '');
    const contactMatches =
      phoneSearch.length >= 3
        ? await this.prismaRepository.contact.findMany({
            where: {
              instanceId: { in: Object.keys(InstancesObject) },
              remoteJid: { contains: phoneSearch, mode: 'insensitive' },
            },
            take: 100,
          })
        : [];
    const uniqueContacts = Array.from(
      new Set([
        ...messages.filter((m) => !m.remotejid.includes('@g.us')).map((m) => `${m.instanceId}#${m.remotejid}`),
        ...contactMatches.filter((c) => !c.remoteJid.includes('@g.us')).map((c) => `${c.instanceId}#${c.remoteJid}`),
      ]),
    );
    const contacts_promises = uniqueContacts.map((m) => {
      return this.prismaRepository.contact.findFirst({
        where: { instanceId: m.split('#')[0], remoteJid: m.split('#')[1] },
      });
    });
    const uniqueGroups = Array.from(
      new Set(messages.filter((m) => m.remotejid.includes('@g.us')).map((m) => `${m.instanceId}#${m.remotejid}`)),
    );

    const groups_promises = uniqueGroups.map(async (g) => {
      const instanceId = g.split('#')[0];
      const instanceName = InstancesObject[instanceId];
      const groupJid = g.split('#')[1];
      const group = await this.waMonitor.waInstances[instanceName].findGroup({ groupJid }, 'inner');

      return group ? { ...group, instanceId: instanceId, instanceName } : null;
    });

    const [...contacts_solved] = await Promise.all([...contacts_promises]);
    const [...groups_solved] = await Promise.all([...groups_promises]);

    const contacts = Object.fromEntries(
      contacts_solved.filter((c) => c != null).map((c) => [`${c.instanceId}#${c.remoteJid}`, c]),
    );
    const groups = Object.fromEntries(
      groups_solved.filter((g) => g !== null).map((g) => [`${g.instanceId}#${g.id}`, g]),
    );

    for (let i = 0; i < messages.length; i++) {
      const message = messages[i];
      const info = message.remotejid.split('@');
      let type;
      let tinfo;
      if (info[1] == 'g.us') {
        tinfo = groups[`${message.instanceId}#${message.remotejid}`];
        type = 'GROUP';
      } else {
        tinfo = contacts[`${message.instanceId}#${message.remotejid}`];
        type = 'CONTACT';
      }

      data.push({
        message: message,

        owner: InstancesObject[message.instanceId],
        conversation: `${InstancesObject[message.instanceId]}#${info}`,
        type: type,
        info: tinfo,
      });
    }

    const messageConversationKeys = new Set(data.map((item) => item.conversation));
    for (let i = 0; i < contactMatches.length; i++) {
      const contact = contactMatches[i];
      if (contact.remoteJid.includes('@g.us')) continue;

      const info = contact.remoteJid.split('@');
      const conversation = `${InstancesObject[contact.instanceId]}#${info}`;
      if (messageConversationKeys.has(conversation)) continue;

      data.push({
        message: null,
        owner: InstancesObject[contact.instanceId],
        conversation,
        type: 'CONTACT',
        info: contact,
      });
    }

    return { data };
  }
  public async updateContactCRM(
    { instanceName }: InstanceDto,
    contact_id: string,
    kwik_contact_id: number,
    kwik_contact_name: string,
  ) {
    const instance = await this.prismaRepository.instance.findFirst({ where: { name: instanceName } });
    if (!instance) {
      return { status: 'error', message: 'instance not found' };
    }

    const contactWhere = {
      instanceId: instance.id,
      OR: [{ id: contact_id }, { remoteJid: contact_id }],
    };

    const contact = await this.prismaRepository.contact.findFirst({
      where: contactWhere,
    });

    if (!contact) {
      return { status: 'error', message: 'contact not found' };
    }

    const updateWhere = {
      instanceId: instance.id,
      id: contact.id,
    };

    const updateResult = await this.prismaRepository.contact.updateMany({
      where: updateWhere,
      data: { kwik_contact_id: kwik_contact_id.toString(), kwik_contact_name },
    });

    const updated = await this.prismaRepository.contact.findFirst({
      where: updateWhere,
    });

    return { status: updateResult.count ? 'ok' : 'error', updated };
  }

  public async updateCRMInfo(kwik_contact_id: number, kwik_contact_name: string) {
    const response = await this.prismaRepository.contact.updateMany({
      where: { kwik_contact_id: kwik_contact_id.toString() },
      data: { kwik_contact_name },
    });
    const response2 = await this.prismaRepository.contact.updateMany({
      where: { kwik_contact_id: kwik_contact_id.toString() },
      data: { kwik_contact_name },
    });

    // Prisma only gives you `count`
    const totalUpdated = response.count + response2.count;

    return { status: 'ok', updated: totalUpdated };
  }

  public async deleteCRMInfo(kwik_contact_id: number) {
    const response = await this.prismaRepository.contact.updateMany({
      where: { kwik_contact_id: kwik_contact_id.toString() },
      data: { kwik_contact_name: '', kwik_contact_id: '' },
    });
    const response2 = await this.prismaRepository.contact.updateMany({
      where: { kwik_contact_id: kwik_contact_id.toString() },
      data: { kwik_contact_name: '', kwik_contact_id: '' },
    });

    // Prisma only gives you `count`
    const totalUpdated = response.count + response2.count;

    return { status: 'ok', updated: totalUpdated };
  }

  public async flagRestrictedWords({ instanceName }: InstanceDto, message_id: string, word: string, group: string) {
    const instance = await this.prismaRepository.instance.findFirst({ where: { name: instanceName } });

    if (!instance) {
      return { status: 'error', message: `instance not found: ${instanceName}` };
    }

    let message: any = null;

    const viewMessage = await this.prismaRepository.messageWithRemoteJid.findFirst({
      where: { instanceId: instance.id, messageid: message_id },
      select: { id: true, messageid: true, remotejid: true },
    });

    if (viewMessage) {
      message = { id: viewMessage.id };
    } else {
      message = await this.prismaRepository.message.findFirst({
        where: {
          instanceId: instance.id,
          key: {
            path: ['id'],
            equals: message_id,
          },
        },
        select: { id: true },
      });
    }

    if (!message) {
      return { status: 'error', message: 'message not found' };
    }

    const updated = await this.prismaRepository.message.update({
      where: {
        id: message.id,
      },
      data: {
        restricted: true,
        restricted_word: word,
        restricted_group: group,
      },
    });

    return { status: 'ok', updated: updated };
  }

  public async updateTranscription(
    { instanceName }: InstanceDto,
    message_id: string,
    text: string,
    status: string,
    error: string,
  ) {
    const instance = await this.prismaRepository.instance.findFirst({ where: { name: instanceName } });
    const message = await this.prismaRepository.message.findFirst({
      where: { instanceId: instance.id, id: message_id },
    });

    if (message) {
      const updated = await this.prismaRepository.message.update({
        where: {
          instanceId: instance.id,
          id: message_id,
        },
        data: {
          transcription: text,
          transcription_status: status,
          transcription_error: error,
        },
      });
      return { status: 'ok', updated: updated };
    } else {
      return { status: 'error', message: 'message not found' };
    }
  }

  public async fetchContacts({ instanceName }: InstanceDto, body: any) {
    const methodStarted = performance.now();
    let phase = 'instance_lookup';
    let instanceLookupMs = 0;
    let databaseQueryMs = 0;
    let resultCount = 0;

    const owner = body?.where?.owner;
    const instances = await this.prismaRepository.instance.findMany({ where: { name: owner || instanceName } });

    instanceLookupMs = performance.now() - methodStarted;

    const where: any = {
      instanceId: { in: instances.map((instance) => instance.id) },
    };

    if (body?.where?.id) where.remoteJid = body.where.id;

    if (body?.includePreviewDetails && instances.length) {
      const requestedLimit = Number(body.limit ?? 10);
      const requestedSkip = Number(body.skip ?? 0);
      const limit = Number.isFinite(requestedLimit) ? Math.min(Math.max(Math.trunc(requestedLimit), 1), 101) : 10;
      const skip = Number.isFinite(requestedSkip) ? Math.max(Math.trunc(requestedSkip), 0) : 0;
      const timestamp = Number(body.messageTimestamp);
      const search = typeof body.search === 'string' ? body.search.trim().slice(0, 200) : '';
      const searchPattern = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
      const excludedPhones = Array.isArray(body.excludedPhones)
        ? body.excludedPhones.filter((phone: any) => typeof phone === 'string')
        : [];

      const filters = [Prisma.sql`contact."instanceId" IN (${Prisma.join(instances.map((instance) => instance.id))})`];

      filters.push(Prisma.sql`contact.last_message_id IS NOT NULL`);
      filters.push(Prisma.sql`contact.last_message_timestamp IS NOT NULL`);

      if (where.remoteJid) filters.push(Prisma.sql`contact."remoteJid" = ${where.remoteJid}`);

      // if (Number.isFinite(timestamp)) {
      //   filters.push(Prisma.sql`contact.lastmessagetimestamp >= ${Math.trunc(timestamp)}`);
      // }

      if (Number.isFinite(timestamp)) {
        filters.push(Prisma.sql`contact.last_message_timestamp >= ${Math.trunc(timestamp)}`);
      }

      if (excludedPhones.length) {
        filters.push(Prisma.sql`split_part(contact."remoteJid", '@', 1) NOT IN (${Prisma.join(excludedPhones)})`);
      }
      if (search) {
        const searchJids = Array.isArray(body.searchJids)
          ? body.searchJids.filter((jid: any) => typeof jid === 'string')
          : [];
        filters.push(Prisma.sql`(contact."remoteJid" ILIKE ${searchPattern}
          OR contact."pushName" ILIKE ${searchPattern} OR contact.kwik_contact_name ILIKE ${searchPattern}
          ${searchJids.length ? Prisma.sql`OR contact."remoteJid" IN (${Prisma.join(searchJids)})` : Prisma.empty})`);
      }

      phase = 'preview_sql';
      const queryStarted = performance.now();

      // Select the page using metadata before loading message bodies and keys.
      // const result = await this.prismaRepository.$queryRaw(Prisma.sql`
      //   SELECT page.id, page."remoteJid", page."pushName", page."profilePicUrl", page."instanceId",
      //          page.kwik_contact_id, page.kwik_contact_name, page.instancename,
      //          message.message, message."messageType" AS messagetype,
      //          message."messageTimestamp" AS lastmessagetimestamp,
      //          message.key->>'fromMe' AS fromme, message.key AS last_message_key
      //   FROM (
      //     SELECT contact.id, contact."remoteJid", contact."pushName", contact."profilePicUrl",
      //            contact."instanceId", contact.kwik_contact_id, contact.kwik_contact_name,
      //            contact.instancename, contact.last_message_id, contact.lastmessagetimestamp
      //     FROM contact_with_last_message contact
      //     WHERE ${Prisma.join(filters, ' AND ')}
      //     ORDER BY contact.lastmessagetimestamp DESC, contact."remoteJid" ASC, contact.id ASC
      //     LIMIT ${limit} OFFSET ${skip}
      //   ) page
      //   JOIN "Message" message ON message.id = page.last_message_id AND message."instanceId" = page."instanceId"
      //   ORDER BY page.lastmessagetimestamp DESC, page."remoteJid" ASC, page.id ASC
      // `);

      const result = await this.prismaRepository.$queryRaw(Prisma.sql`
        SELECT page.id, page."remoteJid", page."pushName", page."profilePicUrl", page."instanceId",
               page.kwik_contact_id, page.kwik_contact_name, instance.name AS instancename,
               message.message, message."messageType" AS messagetype,
               message."messageTimestamp" AS lastmessagetimestamp,
               message.key->>'fromMe' AS fromme, message.key AS last_message_key
        FROM (
          SELECT contact.id, contact."remoteJid", contact."pushName", contact."profilePicUrl",
                 contact."instanceId", contact.kwik_contact_id, contact.kwik_contact_name,
                 contact.last_message_id, contact.last_message_timestamp
          FROM "Contact" contact
          WHERE ${Prisma.join(filters, ' AND ')}
          ORDER BY contact.last_message_timestamp DESC, contact."remoteJid" ASC, contact.id ASC
          LIMIT ${limit} OFFSET ${skip}
        ) page
        JOIN "Message" message ON message.id = page.last_message_id AND message."instanceId" = page."instanceId"
        JOIN "Instance" instance ON instance.id = page."instanceId"
        ORDER BY page.last_message_timestamp DESC, page."remoteJid" ASC, page.id ASC
      `);

      databaseQueryMs = performance.now() - queryStarted;
      resultCount = Array.isArray(result) ? result.length : 0;

      console.info('[fetchContacts] completed', {
        phase,
        instanceCount: instances.length,
        instanceLookupMs: Number(instanceLookupMs.toFixed(2)),
        databaseQueryMs: Number(databaseQueryMs.toFixed(2)),
        totalMs: Number((performance.now() - methodStarted).toFixed(2)),
        resultCount,
      });

      return result;
    }

    // Last-message date filter. `lastmessagetimestamp: { gte }` is the explicit form; the Mongo-era
    // `'lastMessage.messageTimestamp': { $gte }` that kwikapi has always sent is honored too (it used to be
    // silently ignored, which made date-filtered callers see the newest 100 contacts regardless of date).
    const legacyTimestampFilter = body?.where?.['lastMessage.messageTimestamp'];
    const lastMessageGte = Number(body?.where?.lastmessagetimestamp?.gte ?? legacyTimestampFilter?.$gte);
    if (Number.isFinite(lastMessageGte)) {
      where.lastmessagetimestamp = { gte: Math.trunc(lastMessageGte) };
    }

    phase = 'prisma_findMany';
    const queryStarted = performance.now();

    const data = await this.prismaRepository.contactWithLastMessage.findMany({
      where: where,
      // id tiebreaker keeps limit/skip paging stable when several contacts share a timestamp
      orderBy: [{ lastmessagetimestamp: 'desc' }, { id: 'asc' }],
      take: parseInt(body?.limit || 100),
      skip: parseInt(body?.skip || 0),
    });

    databaseQueryMs = performance.now() - queryStarted;
    resultCount = data.length;

    console.info('[fetchContacts] completed', {
      phase,
      instanceCount: instances.length,
      instanceLookupMs: Number(instanceLookupMs.toFixed(2)),
      databaseQueryMs: Number(databaseQueryMs.toFixed(2)),
      totalMs: Number((performance.now() - methodStarted).toFixed(2)),
      resultCount,
    });

    return data;
  }

  /**
   * Returns a stored message's media as base64, preferring our own S3/MinIO copy (Media row) so that
   * exports do not hit WhatsApp's media servers. Only when no stored copy exists and `allowRemote` is
   * true does it fall back to downloading from WhatsApp; that download is then persisted to S3 + Media,
   * so each media file costs at most one WhatsApp download.
   * Body: { messageId: <Message.id (prisma id)>, allowRemote?: boolean }.
   * Returns { base64, mimetype, fileName, source: 's3' | 'remote' | 'missing' | 'not_found' | 'error', message? }.
   */
  public async getMediaBase64({ instanceName }: InstanceDto, body: { messageId?: string; allowRemote?: boolean }) {
    const messageId = body?.messageId;
    const allowRemote = body?.allowRemote !== false;
    const empty = { base64: null, mimetype: null, fileName: null };

    if (!messageId) {
      return { ...empty, source: 'error', message: 'messageId is required' };
    }

    const instance = await this.prismaRepository.instance.findFirst({ where: { name: instanceName } });
    if (!instance) {
      return { ...empty, source: 'error', message: 'instance not found' };
    }

    if (BUCKET?.ENABLE) {
      const media = await this.prismaRepository.media.findFirst({
        where: { messageId, instanceId: instance.id },
      });
      if (media) {
        try {
          const buffer = await getObjectBuffer(media.fileName);
          if (buffer && buffer.length) {
            return {
              base64: buffer.toString('base64'),
              mimetype: media.mimetype,
              fileName: media.fileName.split('/').pop(),
              source: 's3',
            };
          }
        } catch (error) {
          logger.error(['getMediaBase64: error reading media from bucket', media.fileName, error?.message]);
        }
      }
    }

    if (!allowRemote) {
      return { ...empty, source: 'missing' };
    }

    const waInstance = this.waMonitor.waInstances[instanceName];
    if (!waInstance) {
      return { ...empty, source: 'missing', message: 'instance not loaded' };
    }

    const message = await this.prismaRepository.message.findFirst({
      where: { id: messageId, instanceId: instance.id },
      select: { id: true, key: true, message: true },
    });
    if (!message) {
      return { ...empty, source: 'not_found', message: 'message not found' };
    }

    let media: any;
    try {
      // getBase64FromMediaMessage mutates the message it receives; give it a copy.
      const payload = JSON.parse(JSON.stringify({ key: message.key, message: message.message }));
      media = await waInstance.getBase64FromMediaMessage({ message: payload }, true);
    } catch (error) {
      logger.error(['getMediaBase64: remote download failed', messageId, error?.message ?? String(error)]);
      return { ...empty, source: 'error', message: 'remote download failed' };
    }

    if (!media?.base64) {
      return { ...empty, source: 'missing' };
    }

    const isVideo = media.mediaType === 'videoMessage' || media.mediaType === 'ptvMessage';
    if (
      BUCKET?.ENABLE &&
      media.buffer &&
      (!isVideo || BUCKET.SAVE_VIDEO) &&
      waInstance.isAllowedMediaType(media.mediaType)
    ) {
      try {
        const remoteJid = (message.key as any)?.remoteJid ?? 'unknown';
        const fullName = join(`${instance.id}`, remoteJid, media.mediaType, `${Date.now()}_${media.fileName}`);
        const mimetype = media.mimetype || mimeTypes.lookup(media.fileName) || 'application/octet-stream';
        const uploaded = await uploadFile(fullName, media.buffer, media.buffer.length, {
          'Content-Type': String(mimetype),
        });
        if (!(uploaded instanceof Error)) {
          await this.prismaRepository.media.upsert({
            where: { messageId },
            create: {
              messageId,
              instanceId: instance.id,
              type: media.mediaType,
              fileName: fullName,
              mimetype: String(mimetype),
            },
            update: {},
          });
        }
      } catch (error) {
        logger.error(['getMediaBase64: failed to persist remote media to bucket', messageId, error?.message]);
      }
    }

    return {
      base64: media.base64,
      mimetype: media.mimetype,
      fileName: media.fileName,
      source: 'remote',
    };
  }

  public async fetchMessages({ instanceName }: InstanceDto, body: any) {
    const owner = body?.where?.owner;
    const instance = await this.prismaRepository.instance.findFirst({ where: { name: owner || instanceName } });

    const { where: bodyWhere, orderBy, skip, take } = body ?? {};
    const { remotejid, messageid, ...restWhere } = bodyWhere ?? {};
    // strip view-computed fields and owner which are not valid columns on the base Message model
    delete (restWhere as any).owner;
    delete (restWhere as any).text;

    const data = await this.prismaRepository.message.findMany({
      where: {
        ...restWhere,
        instanceId: instance.id,
        ...(remotejid ? { key: { path: ['remoteJid'], equals: remotejid } } : {}),
        ...(messageid ? { key: { path: ['id'], equals: messageid } } : {}),
      },
      orderBy,
      skip: skip ?? 0,
      take: take ?? 100,
      select: {
        id: true,
        key: true,
        pushName: true,
        participant: true,
        messageType: true,
        message: true,
        contextInfo: true,
        messageTimestamp: true,
        restricted: true,
        instanceId: true,
        status: true,
        MessageUpdate: {
          select: {
            keyId: true,
            remoteJid: true,
            fromMe: true,
            participant: true,
            status: true,
          },
        },
      },
    });

    const enrichedData = data.map((item: any) => ({
      ...item,
      remotejid: item.key?.remoteJid ?? null,
      messageid: item.key?.id ?? null,
      text: item.message?.conversation ?? null,
      MessageUpdate: item.MessageUpdate ?? [],
    }));

    const pollMessages = enrichedData.filter((item: any) => item?.messageType === 'pollCreationMessageV3' && item?.id);
    const eventMessages = enrichedData.filter((item: any) => item?.messageType === 'eventMessage' && item?.id);

    if (!pollMessages.length && !eventMessages.length) {
      return enrichedData;
    }

    const latestPollUpdates = new Map();
    const latestEventResponses = new Map();

    if (pollMessages.length) {
      const pollMessageIds = pollMessages.map((item: any) => item.id);
      const pollMessageKeyIds = pollMessages.map((item: any) => item?.key?.id).filter(Boolean);
      const pollUpdateRows = await this.prismaRepository.messageUpdate.findMany({
        where: {
          OR: [
            {
              messageId: {
                in: pollMessageIds,
              },
            },
            {
              keyId: {
                in: pollMessageKeyIds,
              },
            },
          ],
        },
        orderBy: {
          id: 'desc',
        },
        select: {
          messageId: true,
          keyId: true,
          pollUpdates: true,
        },
      });

      for (const row of pollUpdateRows as any[]) {
        if (Array.isArray(row.pollUpdates) && row.pollUpdates.length) {
          if (row.messageId && !latestPollUpdates.has(row.messageId)) {
            latestPollUpdates.set(row.messageId, row.pollUpdates);
          }

          if (row.keyId && !latestPollUpdates.has(row.keyId)) {
            latestPollUpdates.set(row.keyId, row.pollUpdates);
          }
        }
      }
    }

    if (eventMessages.length) {
      const normalizeEventResponses = (responses: any[] = []) => {
        if (!Array.isArray(responses)) {
          return [];
        }

        return responses
          .map((response, index) => {
            if (!response || typeof response !== 'object') {
              return null;
            }

            const nestedResponse = response.response && typeof response.response === 'object' ? response.response : {};
            const responseKey = response.eventResponseMessageKey || {};
            const identifier = String(
              response.id ||
                response.jid ||
                response.responderJid ||
                response.remoteJid ||
                responseKey.participant ||
                responseKey.remoteJid ||
                `response-${index}`,
            ).trim();

            return {
              id: identifier,
              name: response.name || response.pushName || response.displayName || '',
              response: nestedResponse.response ?? response.response,
              timestampMs: response.timestampMs ?? response.senderTimestampMs ?? nestedResponse.timestampMs,
              extraGuestCount: response.extraGuestCount ?? nestedResponse.extraGuestCount,
            };
          })
          .filter(Boolean);
      };
      const mergeEventResponses = (currentResponses: any[] = [], incomingResponses: any[] = []) => {
        const responseMap = new Map();
        const appendResponses = (responses: any[] = []) => {
          if (!Array.isArray(responses)) {
            return;
          }

          responses.forEach((response, index) => {
            const identifier = String(
              response?.id || response?.jid || response?.responderJid || response?.remoteJid || `response-${index}`,
            ).trim();
            responseMap.set(identifier, {
              ...(responseMap.get(identifier) || {}),
              ...response,
            });
          });
        };

        appendResponses(currentResponses);
        appendResponses(incomingResponses);

        return Array.from(responseMap.values());
      };
      const eventMessageIds = eventMessages.map((item: any) => item.id);
      const eventMessageKeyIds = eventMessages.map((item: any) => item?.key?.id).filter(Boolean);
      const eventResponseRows = await this.prismaRepository.messageUpdate.findMany({
        where: {
          OR: [
            {
              messageId: {
                in: eventMessageIds,
              },
            },
            {
              keyId: {
                in: eventMessageKeyIds,
              },
            },
          ],
          status: 'EVENT_RESPONSE',
        },
        orderBy: {
          id: 'desc',
        },
        select: {
          messageId: true,
          keyId: true,
          pollUpdates: true,
        },
      });

      for (const row of eventResponseRows as any[]) {
        if (Array.isArray(row.pollUpdates) && row.pollUpdates.length) {
          const pollUpdates = normalizeEventResponses(row.pollUpdates);
          if (row.messageId) {
            latestEventResponses.set(
              row.messageId,
              mergeEventResponses(pollUpdates, latestEventResponses.get(row.messageId) || []),
            );
          }

          if (row.keyId) {
            latestEventResponses.set(
              row.keyId,
              mergeEventResponses(pollUpdates, latestEventResponses.get(row.keyId) || []),
            );
          }
        }
      }
    }

    return enrichedData.map((item: any) => {
      if (item?.messageType === 'pollCreationMessageV3') {
        const pollUpdates = latestPollUpdates.get(item.id) || latestPollUpdates.get(item?.key?.id) || [];
        return {
          ...item,
          pollUpdates,
        };
      }

      if (item?.messageType === 'eventMessage') {
        const eventResponses = latestEventResponses.get(item.id) || latestEventResponses.get(item?.key?.id) || [];
        return {
          ...item,
          eventResponses,
        };
      }

      return item;
    });
  }

  /**
   * Triggers a per-conversation history recovery via Baileys' fetchMessageHistory. Does not
   * return the recovered messages — they arrive asynchronously via `messaging-history.set`,
   * correlated by the returned peerDataRequestSessionId.
   */
  public async fetchMessageHistory({ instanceName }: InstanceDto, body: { remoteJid?: string; count?: number }) {
    const remoteJid = body?.remoteJid;
    const count = Number(body?.count) || 50;

    if (!remoteJid) {
      return { status: 'error', message: 'remoteJid is required' };
    }

    const waInstance = this.waMonitor.waInstances[instanceName];

    if (!waInstance) {
      return { status: 'error', message: 'Instance not found' };
    }

    if (waInstance.integration !== Integration.WHATSAPP_BAILEYS) {
      return { status: 'error', message: 'fetchMessageHistory is only supported for the Baileys integration' };
    }

    if (waInstance.connectionStatus?.state !== 'open') {
      return { status: 'error', message: 'Instance is not connected' };
    }

    const instance = await this.prismaRepository.instance.findFirst({ where: { name: instanceName } });

    if (!instance) {
      return { status: 'error', message: 'Instance not found' };
    }

    // Anchor: oldest known message for this conversation, same lookup shape as findMessages
    const oldestMessage = await this.prismaRepository.message.findFirst({
      where: {
        instanceId: instance.id,
        key: { path: ['remoteJid'], equals: remoteJid },
      },
      orderBy: { messageTimestamp: 'asc' },
      select: { key: true, messageTimestamp: true },
    });

    if (!oldestMessage?.key) {
      return { status: 'error', message: 'No known messages for this conversation; cannot resolve a recovery anchor' };
    }

    try {
      const peerDataRequestSessionId = await waInstance.client.fetchMessageHistory(
        count,
        oldestMessage.key as any,
        oldestMessage.messageTimestamp,
      );

      return { status: 'success', peerDataRequestSessionId };
    } catch (error) {
      logger.error({ msg: 'fetchMessageHistory failed', error, instanceName, remoteJid });
      return { status: 'error', message: error?.toString() };
    }
  }
}
