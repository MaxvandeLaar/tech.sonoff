'use strict';

const { ZigBeeDriver } = require('homey-zigbeedriver');

class SensorSNZB06P24Driver extends ZigBeeDriver {

  async onInit() {
    await super.onInit();

    this.homey.flow.getActionCard('SNZB-06P24_set_detection_range')
      .registerRunListener(({ device, range }) => device.setDetectionRange(Number(range)));

    this.homey.flow.getActionCard('SNZB-06P24_set_detection_zone')
      .registerRunListener(({ device, zone, state }) => device.setDetectionZoneEnabled(zone, state === 'on'));

    this.homey.flow.getConditionCard('SNZB-06P24_detection_range_is')
      .registerRunListener(({ device, range }) => device.getCapabilityValue('detection_range') >= Number(range));

    this.homey.flow.getConditionCard('SNZB-06P24_detection_zone_enabled')
      .registerRunListener(({ device, zone }) => device.isDetectionZoneEnabled(zone));
  }

}

module.exports = SensorSNZB06P24Driver;
