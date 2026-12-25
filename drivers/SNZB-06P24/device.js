'use strict';

const { ZigBeeDevice } = require('homey-zigbeedriver');
const { Cluster, CLUSTER } = require('zigbee-clusters');
const SonoffSpecificCluster = require('../../lib/SonoffSpecificCluster');
const SonoffHelpers = require('../../lib/SonoffHelpers');

Cluster.addCluster(SonoffSpecificCluster);

// The device uses 0.5 m detection bands. The first two bands always act as a single zone.
const ZONE_BANDS = {
  detection_zone_1: ['band0', 'band1'],
  detection_zone_2: ['band2'],
  detection_zone_3: ['band3'],
  detection_zone_4: ['band4'],
  detection_zone_5: ['band5'],
  detection_zone_6: ['band6'],
  detection_zone_7: ['band7'],
};

const SPATIAL_LEARNING = {
  START: 0x00,
  STARTED: 0x01,
  RESULT: 0x02,
};

class SensorSNZB06P24 extends ZigBeeDevice {

  async onNodeInit({ zclNode }) {
    this.printNode();

    this.registerCapability('alarm_motion', CLUSTER.OCCUPANCY_SENSING, {
      get: 'occupancy',
      report: 'occupancy',
      reportParser: value => value.occupied,
      getOpts: {
        getOnStart: true,
        getOnOnline: true,
      },
    });

    this.registerCapability('measure_luminance', CLUSTER.ILLUMINANCE_MEASUREMENT, {
      get: 'measuredValue',
      report: 'measuredValue',
      reportParser: value => this.parseIlluminance(value),
      getOpts: {
        getOnStart: true,
        getOnOnline: true,
      },
    });

    this.registerCapabilityListener('button.spatial_learning', () => this.startSpatialLearning());
    zclNode.endpoints[1].clusters[SonoffSpecificCluster.NAME]
      .onSpatialLearning = payload => this.onSpatialLearning(payload);

    if (this.isFirstInit()) {
      await SonoffHelpers.configureReporting(this, [
        {
          endpointId: 1,
          cluster: CLUSTER.OCCUPANCY_SENSING,
          attributeName: 'occupancy',
          minInterval: 0,
          maxInterval: 3600,
        },
        {
          endpointId: 1,
          cluster: CLUSTER.ILLUMINANCE_MEASUREMENT,
          attributeName: 'measuredValue',
          minInterval: 10,
          maxInterval: 3600,
          minChange: 500, // Logarithmic scale, equals a change of about 12%
        },
      ]);
    }

    await this.syncSettings(zclNode);
  }

  /**
   * Converts the ZCL illuminance value (10000 * log10(lux) + 1) to lux.
   */
  parseIlluminance(measuredValue) {
    if (measuredValue === 0xFFFF) return null; // Invalid measurement
    if (measuredValue === 0) return 0; // Too low to be measured
    return Math.round(10 ** ((measuredValue - 1) / 10000));
  }

  /**
   * Updates the Homey settings with the values that are stored on the device.
   */
  async syncSettings(zclNode) {
    const settings = {};
    const { clusters } = zclNode.endpoints[1];

    try {
      const { pirOccupiedToUnoccupiedDelay: timeout } = await clusters[CLUSTER.OCCUPANCY_SENSING.NAME]
        .readAttributes(['pirOccupiedToUnoccupiedDelay']);
      if (timeout !== undefined) settings.occupancy_timeout = timeout;
    } catch (error) {
      this.error('Could not read the occupancy timeout', error);
    }

    try {
      const values = await clusters[SonoffSpecificCluster.NAME]
        .readAttributes(['occupancy_zone_enable', 'illumination_offset', 'radar_sensitivity']);
      if (values.illumination_offset !== undefined) settings.illumination_offset = values.illumination_offset;
      if (values.radar_sensitivity !== undefined) settings.radar_sensitivity = values.radar_sensitivity;
      if (values.occupancy_zone_enable !== undefined) {
        for (const [zone, bands] of Object.entries(ZONE_BANDS)) {
          settings[zone] = bands.some(band => values.occupancy_zone_enable[band]);
        }
      }
    } catch (error) {
      this.error('Could not read the Sonoff specific settings', error);
    }

    if (Object.keys(settings).length > 0) {
      await this.setSettings(settings).catch(err => this.error('Could not update settings', err));
    }
  }

  async onSettings({ newSettings, changedKeys }) {
    const sonoffAttributes = {};

    for (const key of ['illumination_offset', 'radar_sensitivity']) {
      if (changedKeys.includes(key)) sonoffAttributes[key] = newSettings[key];
    }

    if (changedKeys.some(key => key in ZONE_BANDS)) {
      sonoffAttributes.occupancy_zone_enable = Object.entries(ZONE_BANDS)
        .filter(([zone]) => newSettings[zone])
        .flatMap(([, bands]) => bands);
    }

    // Errors are not caught, so Homey informs the user and keeps the old settings
    if (changedKeys.includes('occupancy_timeout')) {
      await this.writeSettings(CLUSTER.OCCUPANCY_SENSING, {
        pirOccupiedToUnoccupiedDelay: newSettings.occupancy_timeout,
      });
    }
    if (Object.keys(sonoffAttributes).length > 0) {
      await this.writeSettings(SonoffSpecificCluster, sonoffAttributes);
    }
  }

  async writeSettings(cluster, values) {
    this.log(`Writing to ${cluster.NAME}:`, values);
    const response = await this.zclNode.endpoints[1].clusters[cluster.NAME].writeAttributes(values);

    // The write itself can succeed while the device rejects individual attributes
    const rejected = response && response.attributes
      ? response.attributes.find(({ status }) => status !== 'SUCCESS')
      : undefined;
    if (rejected) throw new Error(`Device rejected the setting: ${rejected.status}`);
  }

  async startSpatialLearning() {
    // Payload: sub command (uint8) and a timestamp in ms that identifies this run (uint64)
    const data = Buffer.alloc(9);
    data.writeUInt8(SPATIAL_LEARNING.START, 0);
    data.writeBigUInt64LE(BigInt(Date.now()), 1);

    this.log('Starting spatial learning');
    await this.unsetWarning().catch(this.error);
    // The device answers with its own spatialLearning command, see onSpatialLearning
    await this.zclNode.endpoints[1].clusters[SonoffSpecificCluster.NAME]
      .spatialLearning({ data }, { waitForResponse: false });
  }

  onSpatialLearning({ data }) {
    if (data[0] === SPATIAL_LEARNING.STARTED) {
      this.log('Spatial learning started');
      return;
    }

    if (data[0] === SPATIAL_LEARNING.RESULT && data.length >= 11) {
      // Payload: sub command (uint8), timestamp (uint64), state (uint8), reason (uint8)
      const state = data[9];
      const reason = data[10];
      if (state === 0 && reason === 0) {
        this.log('Spatial learning finished');
        return;
      }
      this.error(`Spatial learning failed, state: ${state}, reason: ${reason}`);
      this.setWarning('Spatial learning failed, please try again.').catch(this.error);
      return;
    }

    this.log('Unknown spatial learning message:', data);
  }

}

module.exports = SensorSNZB06P24;
